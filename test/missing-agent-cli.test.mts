import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type TestContext, vi } from 'vitest';
import { message } from '../src/shared/errors.mts';
import { runIssues } from '../src/worker/loop.mts';
import { pendingIssueBatch } from '../src/worker/pending.mts';
import { processIssue } from '../src/worker/pipeline.mts';
import { PORTS } from '../src/worker/ports.mts';
import { watchIssues } from '../src/worker/watch.mts';
import { type Harness, harness, ISSUE, roles } from './harness.mts';
import { tempDir } from './temp-dir.mts';

const OPEN = [1, 2, 3].map((number) => ({
  ...ISSUE,
  number,
  createdAt: `2026-01-0${number}T00:00:00Z`,
}));

const NOT_FOUND = 'The qa agent could not start: pi was not found on PATH.';

async function withoutAgentCli(t: TestContext): Promise<Harness> {
  const target = await harness(t, { open: OPEN });
  const { ports, repo } = target.context;
  await mkdir(join(repo.root, 'worktree'));
  vi.stubEnv('PATH', await tempDir());
  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  ports.runAgent = PORTS.runAgent;
  return target;
}

function assertNoHandOver(target: Harness): void {
  const handedOver = target.labels
    .filter(({ label }) => label === 'status:needs-human')
    .map(({ number }) => number);
  expect(handedOver, target.comments.join('\n')).toStrictEqual([]);
  expect(target.comments.filter((body) => body.includes('Hand-over'))).toStrictEqual([]);
}

test('a user who starts a run while the configured agent CLI is not installed sees the run fail naming it, with no issue handed over and the later issues left alone', async (t) => {
  const target = await withoutAgentCli(t);
  const { context } = target;

  const result = await runIssues({
    issues: (running) => pendingIssueBatch(context, running),
    process: (issue, slot) => processIssue(context, issue, slot),
    stop: () => false,
    concurrency: 1,
  });

  assertNoHandOver(target);
  expect(message(result.crash?.failure)).toBe(NOT_FOUND);
  expect([...new Set(target.machines)]).toStrictEqual([1]);
});

test('a user who watches while the configured agent CLI is not installed sees the run fail naming it without a wait', async (t) => {
  const target = await withoutAgentCli(t);
  const { context } = target;
  const waits: number[] = [];

  const result = await watchIssues({
    issues: (running) => pendingIssueBatch(context, running),
    process: (issue, slot) => processIssue(context, issue, slot),
    stop: () => false,
    concurrency: 1,
    wait: async (minutes) => {
      waits.push(minutes);
      return false;
    },
    passEnd: async () => undefined,
    unreadable: () => undefined,
    unavailable: () => undefined,
    agentCalls: () => context.availableAgentCalls,
  });

  assertNoHandOver(target);
  expect(message(result.crash?.failure)).toBe(NOT_FOUND);
  expect(waits).toStrictEqual([]);
  expect([...new Set(target.machines)]).toStrictEqual([1]);
});

test('a user who installs the missing agent CLI and starts again sees the claimed issue resumed and finished', async (t) => {
  const first = await withoutAgentCli(t);
  await first.run().catch(() => undefined);
  const saved = (await first.state())!;

  const next = await harness(t, {
    saved,
    issue: { ...ISSUE, labels: ['status:in-progress'] },
  });
  const report = await next.run();

  assertNoHandOver(first);
  expect(report.outcome).toBe('done');
  expect(roles(next)).toStrictEqual(['qa', 'implementer', 'reviewer']);
});
