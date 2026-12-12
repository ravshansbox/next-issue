import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { must } from '../src/shared/exec.mts';
import type { WorkerMessage } from '../src/shared/protocol.mts';
import type { Fields } from '../src/shared/render.mts';
import type { RunSummary } from '../src/shared/summary.mts';
import { runRepo } from '../src/worker/run.mts';
import { startWorker } from '../src/worker/serve.mts';
import { fakeClaude, type Step } from './fake-claude.mts';
import { fakePi, piAssistant, piSession } from './fake-pi.mts';
import { installGh } from './fake-gh.mts';
import { ALL_SCRIPTS, pushPackage, pushScripts, serveBase, writeScripts } from './helpers.mts';
import { tempDir } from './temp-dir.mts';
import { connect, fakeRegistry, fakeRuns, versionCheck, worker } from './worker-harness.mts';

const issues = [
  { number: 1, title: 'issue 1', body: '', createdAt: '2026-01-01T00:00:00Z', labels: [] },
];

async function repoWorker(
  t: TestContext,
  gh: string,
  registry?: string,
  scripts: string[] | null = ALL_SCRIPTS,
  check = versionCheck(0),
) {
  t.mock.method(process.stderr, 'write', () => true);
  const root = await tempDir();
  await must('git', ['init', '-q'], { cwd: root });
  await must('git', ['remote', 'add', 'origin', 'git@github.com:acme/output.git'], {
    cwd: root,
  });
  await serveBase(root);
  await mkdir(join(root, '.next-issue'), { recursive: true });
  await writeFile(
    join(root, '.next-issue', 'config.json'),
    JSON.stringify({ labels: { ready: 'status:todo' } }),
  );
  await writeScripts(root, ALL_SCRIPTS);
  if (scripts === null) {
    await pushPackage(root, null);
  } else {
    await pushScripts(root, scripts);
  }
  await installGh(t, await tempDir(), gh);
  const dir = await tempDir();
  const started = await startWorker({
    root,
    socketPath: join(dir, 'w.sock'),
    lockPath: join(dir, 'w.lock'),
    version: '2.0.0',
    runRepo,
    registry: registry ?? (await fakeRegistry(t, { version: '2.0.0' })).url,
    successorLaunch: () => ({ command: join(root, 'missing'), args: ['serve'] }),
    versionCheck: check,
  });
  assert.ok(started);
  t.after(() => started.close());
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
      assert.equal(value.root, root);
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
  assert.match(lines, / run\.start /);
  assert.match(lines, / issue\.skip /);
  assert.doesNotMatch(lines, / command /);
  const runs = join(root, '.next-issue', 'runs');
  const [log] = (await readdir(runs)).filter((name) => name.endsWith('.jsonl'));
  assert.match(await readFile(join(runs, log!), 'utf8'), /"kind":"command"/);
  assert.equal(end.type === 'end' && end.root, root);
  assert.equal(end.type === 'end' && end.code, 0);
  assert.equal(end.type === 'end' && end.error, undefined);
  assert.deepEqual(
    end.type === 'end' && end.summary?.issues.map((report) => [report.issue, report.outcome]),
    [[1, 'skipped']],
  );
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
  assert.equal(end.type === 'end' && end.code, 1);
  assert.match(end.type === 'end' ? String(end.error) : '', /gh is broken/);
  assert.equal(end.type === 'end' && end.summary, undefined);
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
  "api --paginate") echo '[]' ;;
  "api repos/acme/output/collaborators/ann/permission") echo '{"permission":"admin"}' ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;

async function useClaude(t: TestContext, steps: Step[]): Promise<void> {
  const claude = await fakeClaude(steps);
  t.after(claude.close);
  for (const [name, value] of Object.entries(claude.request.runtime.env)) {
    const before = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (before === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = before;
      }
    });
  }
}

test('a client of a run whose implementer fails with the account error billing_error gets exit code 1 and an error that names the role and the error value, also in the worker log and in the run.fail event', async (t) => {
  await useClaude(t, [{ error: 'Your credit balance is too low to access the Anthropic API.' }]);
  const { root, client } = await repoWorker(t, CLAIMING_GH);
  const written: string[] = [];
  t.mock.method(process.stderr, 'write', (chunk: unknown) => {
    written.push(String(chunk));
    return true;
  });
  client.send({ type: 'start', root, args: ['--watch', 'off'] });
  const { lines, end } = await outputUntilEnd(client, root);
  const failure = /^The implementer agent failed with the account error billing_error: /;
  assert.equal(end.type === 'end' && end.code, 1);
  assert.match(end.type === 'end' ? String(end.error) : '', failure);
  assert.equal(end.type === 'end' && end.summary, undefined);
  assert.ok(written.some((text) => failure.test(text)));
  assert.match(lines, / issue\.stop /);
  const runs = join(root, '.next-issue', 'runs');
  const [log] = (await readdir(runs)).filter((name) => name.endsWith('.jsonl'));
  const records = (await readFile(join(runs, log!), 'utf8'))
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Fields);
  assert.match(String(records.find((record) => record.kind === 'run.fail')?.error), failure);
});

for (const [scripts, what, missing] of [
  [
    ['format', 'lint', 'test'],
    'a base on origin whose package.json lacks `typecheck`',
    /the package\.json on `origin\/main` lacks the script `typecheck`/,
  ],
  [
    null,
    'a base on origin with no package.json',
    /no package\.json at the root of `origin\/main`.*`format`, `lint`, `typecheck` and `test`/,
  ],
] as const) {
  test(`a client that resumes a run in a repository with all four scripts in its main worktree but ${what} sees the run fail with an error naming the missing scripts, before it claims any issue`, async (t) => {
    const { root, client } = await repoWorker(
      t,
      WORKING_GH,
      undefined,
      scripts === null ? null : [...scripts],
    );
    client.send({ type: 'start', root, args: ['--watch', 'on'], resume: true });
    const failed = await client.next(
      (message) => message.type === 'runs' && message.runs[root]?.status === 'failed',
    );
    assert.match(failed.type === 'runs' ? String(failed.runs[root]!.error) : '', missing);
    const { lines, end } = await outputUntilEnd(client, root);
    assert.doesNotMatch(lines, / issue\./);
    assert.equal(end.type === 'end' && end.code, 1);
    assert.match(end.type === 'end' ? String(end.error) : '', missing);
  });
}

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
  assert.ok(JSON.stringify(summary).length > 64 * 1024);
  fake.controls().ended?.(summary);
  fake.finish(0);
  const end = await client.next((message) => message.type === 'end');
  assert.deepEqual(end, { type: 'end', root, code: 0, summary });
});

test('a client whose run is about to claim an issue while npm serves a newer next-issue sees the run claim nothing and stop for an upgrade to that version, even with watching off', async (t) => {
  const registry = await fakeRegistry(t, { version: '2.1.0' });
  const { root, client } = await repoWorker(t, WORKING_GH, registry.url);
  client.send({ type: 'start', root, args: ['--watch', 'off'] });
  const asked = await client.next(
    (message) => message.type === 'runs' && message.runs[root]?.upgrade !== undefined,
  );
  assert.deepEqual(asked.type === 'runs' && asked.runs[root]!.upgrade, {
    from: '2.0.0',
    to: '2.1.0',
    resumes: true,
  });
  const { end } = await outputUntilEnd(client, root);
  assert.deepEqual(end.type === 'end' && end.summary?.issues, []);
  assert.equal(registry.asked(), 1);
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
    assert.deepEqual(
      end.type === 'end' && end.summary?.issues.map((report) => [report.issue, report.outcome]),
      [[1, 'skipped']],
    );
    assert.equal(registry.asked(), 1);
  });
}

test('a client whose run is about to claim an issue while npm serves a newer next-issue that npx cannot run yet sees the run claim the issue on its own version and no upgrade', async (t) => {
  const registry = await fakeRegistry(t, { version: '2.1.0' });
  const checked: string[] = [];
  const { root, client } = await repoWorker(
    t,
    WORKING_GH,
    registry.url,
    ALL_SCRIPTS,
    versionCheck(1, checked),
  );
  client.send({ type: 'start', root, args: ['--watch', 'off'] });
  const { end } = await outputUntilEnd(client, root);
  assert.deepEqual(
    end.type === 'end' && end.summary?.issues.map((report) => [report.issue, report.outcome]),
    [[1, 'skipped']],
  );
  assert.deepEqual(checked, ['2.1.0']);
});

test('a client whose run is about to claim an issue while npm cannot be reached sees the run claim the issue as before', async (t) => {
  const { root, client } = await repoWorker(t, WORKING_GH, 'http://127.0.0.1:1/next-issue/latest');
  client.send({ type: 'start', root, args: ['--watch', 'off'] });
  const { end } = await outputUntilEnd(client, root);
  assert.deepEqual(
    end.type === 'end' && end.summary?.issues.map((report) => [report.issue, report.outcome]),
    [[1, 'skipped']],
  );
});

test('a client that starts a run with --agent pi while the config says claude gets the implementer run with pi and its failed message as a plain agent failure with exit code 1', async (t) => {
  const pi = await fakePi([piSession(), piAssistant('', 'error', 'pi says no')]);
  const before = process.env.PATH;
  process.env.PATH = pi.request.runtime.env.PATH;
  t.after(() => {
    process.env.PATH = before;
  });
  const { root, client } = await repoWorker(t, CLAIMING_GH);
  await writeFile(
    join(root, '.next-issue', 'config.json'),
    JSON.stringify({ agent: 'claude', labels: { ready: 'status:todo' } }),
  );
  client.send({ type: 'start', root, args: ['--agent', 'pi', '--watch', 'off'] });
  const { lines, end } = await outputUntilEnd(client, root);
  assert.equal(end.type === 'end' && end.code, 1);
  assert.match(lines, / run\.start .*agent=pi/);
  assert.match(lines, /The implementer agent failed: pi says no/);
  assert.doesNotMatch(lines, / agent\.unavailable /);
  assert.equal((await pi.call()).args[0], '--mode');
});
