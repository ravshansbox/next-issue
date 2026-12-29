import { expect, test } from 'vitest';
import { APPROVE, changes, harness, minor, roles } from './harness.mts';

test('the worker starts a fix round for a minor finding', async (t) => {
  const target = await harness(t, { verdicts: [minor('The name is long.'), APPROVE] });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(report.reviewRounds).toBe(2);
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer', 'fixer', 'reviewer']);
  expect(target.prompts[3]!.prompt).toMatch(/The name is long\./);
  expect(target.comments[1]!).toMatch(/Review: changes requested/);
});

test('the worker leaves a minor finding and approves in the last review round', async (t) => {
  const target = await harness(t, {
    config: { maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 1 },
    verdicts: [minor('The name is long.')],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer']);
  expect(target.closed).toStrictEqual([7]);
  expect(target.comments[1]!).toMatch(/Review: approved/);
  expect(target.comments[1]!).toMatch(/the review budget is spent/);
});

test('the worker still hands over a blocking finding in the last review round', async (t) => {
  const target = await harness(t, {
    config: { maxPreApprovalReviewRounds: 2, maxPostApprovalReviewRounds: 2 },
    verdicts: [minor('The name is long.'), changes('The count is wrong.')],
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('review budget');
  expect(target.closed).toStrictEqual([]);
});

test('the fixer sees the findings once in the first round and the history later', async (t) => {
  const target = await harness(t, {
    verdicts: [changes('The count is wrong.'), changes('The name is wrong.'), APPROVE],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  const first = target.prompts.find((entry) => entry.role === 'fixer')!.prompt;
  expect(first).toMatch(/The count is wrong\./);
  expect(first).not.toMatch(/Earlier rounds/);
  const second = target.prompts.filter((entry) => entry.role === 'fixer')[1]!.prompt;
  expect(second).toMatch(/## Earlier rounds\nRound 1:\n```untrusted\n- The count is wrong\./);
  expect(second.match(/The name is wrong\./g)?.length).toBe(1);
});

test('the later reviewer sees the earlier findings', async (t) => {
  const target = await harness(t, { verdicts: [changes('The count is wrong.'), APPROVE] });
  await target.run();
  const second = target.prompts.filter((entry) => entry.role === 'reviewer')[1]!.prompt;
  expect(second).toMatch(/Earlier findings\nRound 1:\n```untrusted\n- The count is wrong\./);
});
