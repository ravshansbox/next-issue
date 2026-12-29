import { expect, test } from 'vitest';
import { processIssue } from '../src/worker/pipeline.mts';
import { APPROVE, harness, ISSUE, runLoop } from './harness.mts';

test('a user whose landed change fails its checks and is reverted gets the next ready issue landed by the same run', async (t) => {
  const target = await harness(t, {
    config: { maxCiFixes: 0 },
    open: [ISSUE, { ...ISSUE, number: 8, createdAt: '2026-01-02T00:00:00Z' }],
    baseChecks: ['fail', 'pass'],
  });
  const reports = await runLoop(target);
  expect(target.reverts).toHaveLength(1);
  expect((await target.state())?.halted).toBe(undefined);
  expect(target.comments.join('\n')).toMatch(/The harness reverted the change on main\./);
  expect(reports.map(({ issue, outcome }) => ({ issue, outcome }))).toStrictEqual([
    { issue: 7, outcome: 'needs-human' },
    { issue: 8, outcome: 'done' },
  ]);
});

test('a user with concurrency 2 whose landed change is reverted gets the other approved issue, which was waiting to land, landed and done', async (t) => {
  const target = await harness(t, {
    verdicts: [APPROVE, APPROVE],
    config: { maxCiFixes: 0, maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 1 },
    baseChecks: ['fail', 'pass'],
  });
  const ports = target.context.ports;
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let waiting: () => void = () => {};
  const landingWaits = new Promise<void>((resolve) => {
    waiting = resolve;
  });
  const waitForCiChecks = ports.waitForCiChecks;
  ports.waitForCiChecks = async (...args) => {
    waiting();
    await held;
    return waitForCiChecks(...args);
  };
  let reviewed: () => void = () => {};
  const otherReviewed = new Promise<void>((resolve) => {
    reviewed = resolve;
  });
  const runAgent = ports.runAgent;
  let reviews = 0;
  ports.runAgent = async (...args) => {
    const result = await runAgent(...args);
    if (args[1].name === 'reviewer') {
      reviews += 1;
      if (reviews === 2) {
        reviewed();
      }
    }
    return result;
  };
  const reverting = processIssue(target.context, ISSUE);
  await landingWaits;
  const other = processIssue(target.context, { ...ISSUE, number: 8 });
  await otherReviewed;
  release();
  const [first, second] = await Promise.all([reverting, other]);
  expect(first.outcome).toBe('needs-human');
  expect(target.reverts).toHaveLength(1);
  expect(second.reason).toBe(undefined);
  expect(second.outcome).toBe('done');
  expect(target.closed).toStrictEqual([8]);
});
