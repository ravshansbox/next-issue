import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type TestContext, vi } from 'vitest';
import { parseArgs } from '../src/shared/args.mts';
import { type Fields, render } from '../src/shared/render.mts';
import { runRepo, watchRun } from '../src/worker/run.mts';
import { pendingIssueBatch } from '../src/worker/pending.mts';
import { processIssue } from '../src/worker/pipeline.mts';
import { onOff } from '../src/worker/switch.mts';
import { installGh } from './fake-gh.mts';
import { APPROVE, type Harness, harness, ISSUE, type Plan, runLoop } from './harness.mts';
import { COMMANDS, repository, writeConfig } from './helpers.mts';
import { tempDir } from './temp-dir.mts';

function queue(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    ...ISSUE,
    number: index + 1,
    createdAt: `2026-01-0${index + 1}T00:00:00Z`,
  }));
}

async function claimedInOrder(t: TestContext, count: number, plan: Plan): Promise<Harness> {
  return harness(t, { open: queue(count), verdicts: [APPROVE, APPROVE], ...plan });
}

function failSetupFor(target: Harness, broken: number[]): void {
  const { ports } = target.context;
  const runSetup = ports.runSetup;
  ports.runSetup = async (...args) => {
    const passed = await runSetup(...args);
    const current = target.events.findLast((event) => event.kind === 'setup.start')?.issue;
    return broken.includes(Number(current)) ? { ...passed, code: 1 } : passed;
  };
}

function touched(target: Harness): number[] {
  const numbers = [...target.labels, ...target.machines.map((number) => ({ number }))].map(
    (entry) => entry.number,
  );
  return [...new Set([...numbers, ...target.issueNotes.map((note) => note.number)])].sort();
}

for (const [ending, plan] of [
  ['fails', { setupCode: 1 }],
  ['times out', { setupCode: 1, setupTimedOut: true }],
] as const) {
  test(`a user whose setup command ${ending} for two issues in a row gets both handed over and the later issues left alone`, async (t) => {
    const target = await claimedInOrder(t, 4, plan);
    const reports = await runLoop(target, 1);
    expect(reports.map((report) => [report.issue, report.outcome])).toStrictEqual([
      [1, 'needs-human'],
      [2, 'needs-human'],
    ]);
    expect(touched(target)).toStrictEqual([1, 2]);
  });
}

test('a user whose setup command passes between failures gets claims until it fails for two issues in a row', async (t) => {
  const target = await claimedInOrder(t, 5, {});
  failSetupFor(target, [1, 3, 4, 5]);
  const reports = await runLoop(target, 1);
  const handled = reports.toSorted((left, right) => left.issue - right.issue);
  expect(handled.map((report) => [report.issue, report.outcome])).toStrictEqual([
    [1, 'needs-human'],
    [2, 'done'],
    [3, 'needs-human'],
    [4, 'needs-human'],
  ]);
  expect(touched(target)).toStrictEqual([1, 2, 3, 4]);
});

async function watchingRun(
  target: Harness,
  concurrency: number,
  turn: (issue: number) => Promise<void> = async () => undefined,
) {
  const { context } = target;
  const waits: number[] = [];
  const { reports } = await watchRun(
    parseArgs(['start']),
    {
      issues: (running) => pendingIssueBatch(context, running),
      process: async (issue, slot) => {
        await turn(issue.number);
        return processIssue(context, issue, slot);
      },
      stop: () => false,
      concurrency,
    },
    context,
    {
      interrupts: {
        afterIssue: () => false,
        afterRound: () => false,
        sleep: async (ms) => {
          waits.push(ms);
          return false;
        },
      },
      watching: onOff(true),
    },
    async () => undefined,
  );
  return { reports, waits };
}

test('a user who watches sees the run end without waiting for more issues after setup fails for two in a row', async (t) => {
  const target = await claimedInOrder(t, 4, { setupCode: 1 });
  const { waits } = await watchingRun(target, 1);
  expect(waits).toStrictEqual([]);
  expect(touched(target)).toStrictEqual([1, 2]);
});

test('a user with concurrency 2 gets no further claim when a slot frees while the second failed setup is still being handed over', async (t) => {
  const target = await claimedInOrder(t, 5, {});
  failSetupFor(target, [2, 3, 4, 5]);
  const { ports } = target.context;
  let release = (): void => undefined;
  const handingOver = new Promise<void>((resolve) => {
    release = resolve;
  });
  let passed = (): void => undefined;
  const firstPassed = new Promise<void>((resolve) => {
    passed = resolve;
  });
  const runAgent = ports.runAgent;
  ports.runAgent = async (...args) => {
    passed();
    await handingOver;
    return runAgent(...args);
  };
  const commentOnIssue = ports.commentOnIssue;
  ports.commentOnIssue = async (repo, issue, body) => {
    if (issue === 3) {
      release();
      await vi.waitFor(() => {
        expect(target.events).toContainEqual(
          expect.objectContaining({ kind: 'issue.end', issue: 1 }),
        );
      });
    }
    return commentOnIssue(repo, issue, body);
  };
  const { reports } = await watchingRun(target, 2, async (issue) => {
    if (issue !== 1) {
      await firstPassed;
    }
  });
  expect(reports.map((report) => report.issue).toSorted()).toStrictEqual([1, 2, 3]);
  expect(touched(target)).toStrictEqual([1, 2, 3]);
});

async function brokenMachine(t: TestContext): Promise<{ records: Fields[]; calls: string }> {
  const root = await repository('git@github.com:acme/broken.git');
  await writeConfig(root, {
    commands: { ...COMMANDS, setup: 'false' },
    labels: { ready: 'status:todo' },
  });
  const listed = queue(3).map((issue) => ({
    ...issue,
    labels: issue.labels.map((name) => ({ name })),
  }));
  const dir = await tempDir();
  const calls = join(dir, 'calls');
  await installGh(
    t,
    dir,
    `#!/bin/sh
echo "$*" >> '${calls}'
case "$1 $2" in
  "repo view") echo '{"defaultBranchRef":{"name":"main"}}' ;;
  "issue list") echo '${JSON.stringify(listed)}' ;;
  "issue view") echo '{"number":'$3',"title":"t","body":"","createdAt":"2026-01-01T00:00:00Z","labels":[{"name":"status:todo"}],"state":"OPEN"}' ;;
  "api --hostname"|"label create"|"issue edit"|"issue comment") ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`,
  );
  const records: Fields[] = [];
  await runRepo(root, parseArgs(['start', '--watch', 'off']), {
    interrupts: { afterIssue: () => false, afterRound: () => false, sleep: async () => false },
    watching: onOff(false),
    output: () => undefined,
    onEvent: (record) => {
      records.push(record);
    },
  });
  return { records, calls: await readFile(calls, 'utf8') };
}

test('a user whose machine cannot run the setup command sees both issues handed over, the third left alone and the reason in the worker log', async (t) => {
  const { records, calls } = await brokenMachine(t);
  expect([...calls.matchAll(/^issue comment (\d+)/gm)].map((match) => match[1])).toStrictEqual([
    '1',
    '2',
  ]);
  expect(calls).not.toMatch(/^issue edit 3 /m);
  expect(records.map((record) => render(record)).join('')).toMatch(
    /setup failed for (two|2)( different)? issues in a row/i,
  );
});
