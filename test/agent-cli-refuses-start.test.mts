import { mkdir, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { expect, test, type TestContext, vi } from 'vitest';
import { message } from '../src/shared/errors.mts';
import { runIssues } from '../src/worker/loop.mts';
import { pendingIssueBatch } from '../src/worker/pending.mts';
import { processIssue } from '../src/worker/pipeline.mts';
import { PORTS } from '../src/worker/ports.mts';
import { watchIssues } from '../src/worker/watch.mts';
import { type Harness, harness, ISSUE, roles } from './harness.mts';
import { tempDir } from './temp-dir.mts';

const MODEL = 'claude-opus-4-typo';

const REFUSAL = `Error: Model "${MODEL}" not found. Use --list-models to see available models.`;

const REFUSES = `echo '${REFUSAL}' >&2\nexit 1`;

const FAILS_IN_SESSION = `echo '{"type":"session","id":"session-1"}'\necho 'pi crashed' >&2\nexit 1`;

const OPEN = [1, 2, 3].map((number) => ({
  ...ISSUE,
  number,
  createdAt: `2026-01-0${number}T00:00:00Z`,
}));

async function withPi(t: TestContext, script: string): Promise<Harness> {
  const bin = await tempDir();
  await writeFile(join(bin, 'pi'), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH}`);
  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const target = await harness(t, { open: OPEN, config: { models: { default: MODEL } } });
  const { ports, repo } = target.context;
  await mkdir(join(repo.root, 'worktree'));
  ports.runAgent = PORTS.runAgent;
  return target;
}

function run(target: Harness) {
  const { context } = target;
  return runIssues({
    issues: (running) => pendingIssueBatch(context, running),
    process: (issue, slot) => processIssue(context, issue, slot),
    stop: () => false,
    concurrency: 1,
  });
}

function handedOver(target: Harness): number[] {
  return target.labels
    .filter(({ label }) => label === 'status:needs-human')
    .map(({ number }) => number);
}

function assertNoHandOver(target: Harness): void {
  expect(handedOver(target), target.comments.join('\n')).toStrictEqual([]);
  expect(target.comments.filter((body) => body.includes('Hand-over'))).toStrictEqual([]);
}

test('a user who mistypes the pi model in models.default sees the run fail naming the model, with no issue handed over and the later issues left alone', async (t) => {
  const target = await withPi(t, REFUSES);

  const result = await run(target);

  assertNoHandOver(target);
  expect(message(result.crash?.failure)).toContain(REFUSAL);
  expect([...new Set(target.machines)]).toStrictEqual([1]);
});

test('a user who watches with a mistyped pi model sees the run fail naming the model without a wait', async (t) => {
  const target = await withPi(t, REFUSES);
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
  expect(message(result.crash?.failure)).toContain(REFUSAL);
  expect(waits).toStrictEqual([]);
  expect([...new Set(target.machines)]).toStrictEqual([1]);
});

test('a user who corrects the pi model and starts again sees the claimed issue resumed and finished', async (t) => {
  const first = await withPi(t, REFUSES);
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

test('a user whose pi fails after its session started sees each issue handed over', async (t) => {
  const target = await withPi(t, FAILS_IN_SESSION);

  const result = await run(target);

  expect(handedOver(target)).toStrictEqual([1, 2, 3]);
  expect(result.crash).toBeUndefined();
});
