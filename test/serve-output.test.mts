import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, vi, type TestContext, test } from 'vitest';
import { must } from '../src/shared/exec.mts';
import type { WorkerMessage } from '../src/shared/protocol.mts';
import type { Fields } from '../src/shared/render.mts';
import type { RunSummary } from '../src/shared/summary.mts';
import { runRepo } from '../src/worker/run.mts';
import { startWorker } from '../src/worker/serve.mts';
import { fakeClaude, fakeClaudeForPi, type Step, text } from './fake-claude.mts';
import { installGh } from './fake-gh.mts';
import { COMMANDS, serveBase } from './helpers.mts';
import { tempDir } from './temp-dir.mts';
import { connect, fakeRegistry, fakeRuns, versionCheck, worker } from './worker-harness.mts';

const issues = [
  { number: 1, title: 'issue 1', body: '', createdAt: '2026-01-01T00:00:00Z', labels: [] },
];

async function repoWorker(
  t: TestContext,
  gh: string,
  registry?: string,
  commands: Partial<typeof COMMANDS> = COMMANDS,
  check = versionCheck(0),
) {
  vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
  const root = await tempDir();
  await must('git', ['init', '-q'], { cwd: root });
  await must('git', ['remote', 'add', 'origin', 'git@github.com:acme/output.git'], {
    cwd: root,
  });
  await serveBase(root);
  await mkdir(join(root, '.next-issue'), { recursive: true });
  await writeFile(
    join(root, '.next-issue', 'config.json'),
    JSON.stringify({ commands, labels: { ready: 'status:todo' } }),
  );
  await installGh(t, await tempDir(), gh);
  const dir = await tempDir();
  const started = (await startWorker({
    root,
    socketPath: join(dir, 'w.sock'),
    lockPath: join(dir, 'w.lock'),
    version: '2.0.0',
    runRepo,
    registry: registry ?? (await fakeRegistry(t, { version: '2.0.0' })).url,
    successorLaunch: () => ({ command: join(root, 'missing'), args: ['serve'] }),
    versionCheck: check,
  }))!;
  expect(started).toBeTruthy();
  t.onTestFinished(async () => {
    await started.close();
  });
  return { root, client: await connect(t, join(dir, 'w.sock')) };
}

const WORKING_GH = `#!/bin/sh
case "$1 $2" in
  "repo view") echo '{"defaultBranchRef":{"name":"main"}}' ;;
  "issue list") echo '${JSON.stringify(issues)}' ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;

async function outputUntilEnd(
  client: Awaited<ReturnType<typeof connect>>,
  root: string,
): Promise<{ lines: string; end: WorkerMessage }> {
  let lines = '';
  for (;;) {
    const value = await client.next(
      (message) => message.type === 'output' || message.type === 'end',
    );
    if (value.type === 'output') {
      expect(value.root).toBe(root);
      lines += value.text;
    } else {
      return { lines, end: value };
    }
  }
}

test('a client that starts a run gets the milestone and normal lines but not the commands, then the summary and exit code, while the run log keeps every event', async (t) => {
  const { root, client } = await repoWorker(t, WORKING_GH);
  client.send({ type: 'start', root, args: ['--watch', 'off'] });
  const { lines, end } = await outputUntilEnd(client, root);
  expect(lines).toMatch(/ run\.start /);
  expect(lines).toMatch(/ issue\.skip /);
  expect(lines).not.toMatch(/ command /);
  const runs = join(root, '.next-issue', 'runs');
  const [log] = (await readdir(runs)).filter((name) => name.endsWith('.jsonl'));
  expect(await readFile(join(runs, log!), 'utf8')).toMatch(/"kind":"command"/);
  expect(end.type === 'end' && end.root).toBe(root);
  expect(end.type === 'end' && end.code).toBe(0);
  expect(end.type === 'end' && end.error).toBe(undefined);
  expect(
    end.type === 'end' && end.summary?.issues.map((report) => [report.issue, report.outcome]),
  ).toStrictEqual([[1, 'skipped']]);
});

test('a client of a run that fails gets exit code 1 and the error text of next-issue start', async (t) => {
  const { root, client } = await repoWorker(
    t,
    `#!/bin/sh
echo "gh is broken" >&2
exit 1
`,
  );
  client.send({ type: 'start', root, args: ['--watch', 'off'] });
  const { end } = await outputUntilEnd(client, root);
  expect(end.type === 'end' && end.code).toBe(1);
  expect(end.type === 'end' ? String(end.error) : '').toMatch(/gh is broken/);
  expect(end.type === 'end' && end.summary).toBe(undefined);
});

const ready = { ...issues[0]!, labels: [{ name: 'status:todo' }] };

const editors = {
  data: {
    repository: {
      issue: {
        title: ready.title,
        body: ready.body,
        author: { login: 'ann' },
        editor: null,
        lastEditedAt: null,
        timelineItems: { nodes: [] },
      },
    },
  },
};

const CLAIMING_GH = `#!/bin/sh
case "$1 $2" in
  "repo view") echo '{"defaultBranchRef":{"name":"main"}}' ;;
  "issue list") echo '${JSON.stringify([ready])}' ;;
  "issue view") echo '${JSON.stringify({ ...ready, state: 'OPEN' })}' ;;
  "issue edit" | "label create") ;;
  "api graphql") echo '${JSON.stringify(editors)}' ;;
  "api --hostname")
    case "$3 $4" in
      "github.com --paginate") echo '[]' ;;
      "github.com repos/acme/output/collaborators/ann/permission") echo '{"permission":"admin"}' ;;
      *) echo "unexpected: $*" >&2; exit 1 ;;
    esac ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;

async function useClaude(t: TestContext, steps: Step[]): Promise<void> {
  useAgentApi(t, await fakeClaude(steps));
}

function useAgentApi(
  t: TestContext,
  fake: { close: () => Promise<void>; request: { runtime: { env: Record<string, string> } } },
): void {
  t.onTestFinished(fake.close);
  for (const [name, value] of Object.entries(fake.request.runtime.env)) {
    const before = process.env[name];
    process.env[name] = value;
    t.onTestFinished(() => {
      if (before === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = before;
      }
    });
  }
}

test('a client of a run whose implementer fails with the account error billing_error gets exit code 1 and an error that names the role and the error value, also in the worker log and in the run.fail event', async (t) => {
  await useClaude(t, [
    text('no-tests: no behaviour to test'),
    { error: 'Your credit balance is too low to access the Anthropic API.' },
  ]);
  const { root, client } = await repoWorker(t, CLAIMING_GH);
  const written: string[] = [];
  vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
    written.push(String(chunk));
    return true;
  }) as never);
  client.send({ type: 'start', root, args: ['--cli', 'claude', '--watch', 'off'] });
  const { lines, end } = await outputUntilEnd(client, root);
  const failure = /^The implementer agent failed with the account error billing_error: /;
  expect(end.type === 'end' && end.code).toBe(1);
  expect(end.type === 'end' ? String(end.error) : '').toMatch(failure);
  expect(end.type === 'end' && end.summary).toBe(undefined);
  expect(written.some((text) => failure.test(text))).toBeTruthy();
  expect(lines).toMatch(/ issue\.stop /);
  const runs = join(root, '.next-issue', 'runs');
  const [log] = (await readdir(runs)).filter((name) => name.endsWith('.jsonl'));
  const records = (await readFile(join(runs, log!), 'utf8'))
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Fields);
  expect(String(records.find((record) => record.kind === 'run.fail')?.error)).toMatch(failure);
});

test('a client that resumes a run in a repository whose config lacks commands.lint sees the run fail with an error naming lint, before it claims any issue', async (t) => {
  const { root, client } = await repoWorker(t, WORKING_GH, undefined, {
    ...COMMANDS,
    lint: undefined,
  });
  const missing = /lacks the command lint\./;
  client.send({ type: 'start', root, args: ['--watch', 'on'], resume: true });
  const failed = await client.next(
    (message) => message.type === 'runs' && message.runs[root]?.status === 'failed',
  );
  expect(failed.type === 'runs' ? String(failed.runs[root]!.error) : '').toMatch(missing);
  const { lines, end } = await outputUntilEnd(client, root);
  expect(lines).not.toMatch(/ issue\./);
  expect(end.type === 'end' && end.code).toBe(1);
  expect(end.type === 'end' ? String(end.error) : '').toMatch(missing);
});

test('a client of a run whose summary is larger than 64 KiB gets the whole summary in the end message', async (t) => {
  const fake = fakeRuns();
  const { root, socketPath } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root, args: ['--watch', 'off'] });
  await client.next((message) => message.type === 'runs' && message.runs[root] !== undefined);
  const summary: RunSummary = {
    runId: 'run',
    logFile: 'run.jsonl',
    roles: {},
    counts: {},
    total: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    issues: Array.from({ length: 2000 }, (_, index) => ({
      issue: index + 1,
      outcome: 'needs-human' as const,
      reason: 'x'.repeat(1000),
      ciFixes: 0,
      reviewRounds: 0,
      ms: 0,
    })),
  };
  expect(JSON.stringify(summary).length > 64 * 1024).toBeTruthy();
  fake.controls().ended?.(summary);
  fake.finish(0);
  const end = await client.next((message) => message.type === 'end');
  expect(end).toStrictEqual({ type: 'end', root, code: 0, summary });
});

test('a client whose run starts a pass while npm serves a newer next-issue sees the run claim nothing and stop for an upgrade to that version, even with watching off', async (t) => {
  const registry = await fakeRegistry(t, { version: '2.1.0' });
  const { root, client } = await repoWorker(t, WORKING_GH, registry.url);
  client.send({ type: 'start', root, args: ['--watch', 'off'] });
  const asked = await client.next(
    (message) => message.type === 'runs' && message.runs[root]?.upgrade !== undefined,
  );
  expect(asked.type === 'runs' && asked.runs[root]!.upgrade).toStrictEqual({
    from: '2.0.0',
    to: '2.1.0',
    resumes: true,
  });
  const { end } = await outputUntilEnd(client, root);
  expect(end.type === 'end' && end.summary?.issues).toStrictEqual([]);
  expect(registry.asked()).toBe(1);
});

for (const [answer, what] of [
  [{ version: '2.0.0' }, 'the same version'],
  [{ version: '1.9.0' }, 'an older version'],
  [{ status: 500 }, 'an error'],
  ['silent', 'nothing for 3 seconds'],
] as const) {
  test(`a client whose run is about to claim an issue while npm answers with ${what} sees the run claim the issue as before`, async (t) => {
    const registry = await fakeRegistry(t, answer);
    const { root, client } = await repoWorker(t, WORKING_GH, registry.url);
    client.send({ type: 'start', root, args: ['--watch', 'off'] });
    const { end } = await outputUntilEnd(client, root);
    expect(
      end.type === 'end' && end.summary?.issues.map((report) => [report.issue, report.outcome]),
    ).toStrictEqual([[1, 'skipped']]);
    expect(registry.asked()).toBe(2);
  });
}

test('a client whose run is about to claim an issue while npm serves a newer next-issue that npx cannot run yet sees the run claim the issue on its own version and no upgrade', async (t) => {
  const registry = await fakeRegistry(t, { version: '2.1.0' });
  const checked: string[] = [];
  const { root, client } = await repoWorker(
    t,
    WORKING_GH,
    registry.url,
    COMMANDS,
    versionCheck(1, checked),
  );
  client.send({ type: 'start', root, args: ['--watch', 'off'] });
  const { end } = await outputUntilEnd(client, root);
  expect(
    end.type === 'end' && end.summary?.issues.map((report) => [report.issue, report.outcome]),
  ).toStrictEqual([[1, 'skipped']]);
  expect(checked).toStrictEqual(['2.1.0', '2.1.0']);
});

test('a client whose run is about to claim an issue while npm cannot be reached sees the run claim the issue as before', async (t) => {
  const { root, client } = await repoWorker(t, WORKING_GH, 'http://127.0.0.1:1/next-issue/latest');
  client.send({ type: 'start', root, args: ['--watch', 'off'] });
  const { end } = await outputUntilEnd(client, root);
  expect(
    end.type === 'end' && end.summary?.issues.map((report) => [report.issue, report.outcome]),
  ).toStrictEqual([[1, 'skipped']]);
});

test('a client that starts a run with --cli pi while the config says claude gets the implementer run with pi and its failed message as a plain agent failure with exit code 1', async (t) => {
  useAgentApi(
    t,
    await fakeClaudeForPi([text('no-tests: no behaviour to test'), { error: 'pi says no' }]),
  );
  const { root, client } = await repoWorker(t, CLAIMING_GH);
  await writeFile(
    join(root, '.next-issue', 'config.json'),
    JSON.stringify({ cli: 'claude', commands: COMMANDS, labels: { ready: 'status:todo' } }),
  );
  client.send({ type: 'start', root, args: ['--cli', 'pi', '--watch', 'off'] });
  const { lines, end } = await outputUntilEnd(client, root);
  expect(end.type === 'end' && end.code).toBe(1);
  expect(lines).toMatch(/ run\.start .*cli=pi/);
  expect(lines).toMatch(/The implementer agent failed: .*pi says no/);
  expect(lines).not.toMatch(/ agent\.unavailable /);
});
