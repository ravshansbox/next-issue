import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { message } from '../src/shared/errors.mts';
import { runIssues } from '../src/worker/loop.mts';
import { pendingIssueBatch } from '../src/worker/pending.mts';
import { processIssue } from '../src/worker/pipeline.mts';
import { PORTS } from '../src/worker/ports.mts';
import { fakeClaude } from './fake-claude.mts';
import { harness, ISSUE } from './harness.mts';

const MODEL = 'claude-opus-4-typo';

const OPEN = [1, 2, 3].map((number) => ({
  ...ISSUE,
  number,
  createdAt: `2026-01-0${number}T00:00:00Z`,
}));

test('a user who mistypes the Claude model in models.default sees the run fail naming the model, with no issue handed over and the later issues left alone', async (t) => {
  const claude = await fakeClaude([
    { error: `model: ${MODEL}`, status: 404, type: 'not_found_error' },
  ]);
  t.onTestFinished(claude.close);
  const target = await harness(t, {
    open: OPEN,
    config: { cli: 'claude', models: { default: MODEL } },
  });
  const { context } = target;
  await mkdir(join(context.repo.root, 'worktree'));
  context.ports.runAgent = (recorder, request) =>
    PORTS.runAgent(recorder, { ...request, runtime: claude.request.runtime });

  const result = await runIssues({
    issues: (running) => pendingIssueBatch(context, running),
    process: (issue, slot) => processIssue(context, issue, slot),
    stop: () => false,
    concurrency: 1,
  });

  const handedOver = target.labels
    .filter(({ label }) => label === 'status:needs-human')
    .map(({ number }) => number);
  expect(handedOver, target.comments.join('\n')).toStrictEqual([]);
  expect(target.comments.filter((body) => body.includes('Hand-over'))).toStrictEqual([]);
  expect(message(result.crash?.failure)).toContain(MODEL);
  expect([...new Set(target.machines)]).toStrictEqual([1]);
});
