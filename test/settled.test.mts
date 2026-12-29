import { expect, test } from 'vitest';
import { APPROVE, changes, harness, roles } from './harness.mts';

const RESOLVED = 'resolved: the new test failed with the fix reverted and passes with it';
const SETTLED = { verdicts: [changes('Show the test fail.'), APPROVE], fixerText: [RESOLVED] };

test('a fixer that settles every finding with no code change keeps the round going', async (t) => {
  const target = await harness(t, { ...SETTLED });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer', 'fixer', 'reviewer']);
  expect(target.comments[2]!).toMatch(
    /### next-issue · Fixer: settled with no change\n\nthe new test failed with the fix reverted/,
  );
});

test('the next reviewer reads the settled note of the fixer', async (t) => {
  const target = await harness(t, { ...SETTLED });
  await target.run();
  const second = target.prompts.filter((entry) => entry.role === 'reviewer')[1]!.prompt;
  expect(second).toMatch(
    /The fixer settled every finding of this round with no code change:\n```untrusted\nthe new test failed/,
  );
});

test('a fixer that settles the findings and leaves a change hands the issue to a person', async (t) => {
  const target = await harness(t, { fixerWrites: true, ...SETTLED });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('dispute with changes');
  expect(target.comments.at(-1)!).toMatch(
    /settled the findings: the new test failed with the fix reverted and passes with it The fixer left a change behind;/,
  );
});

test('a review fixer that settles the findings and leaves edits gets them saved in a dispute branch', async (t) => {
  const target = await harness(t, { fixerWrites: true, ...SETTLED });
  await target.run();
  expect(target.saves).toBe(1);
  expect(target.asides).toStrictEqual([{ target: '1', aside: '7-dispute-2' }]);
  expect(target.comments.at(-1)!).toMatch(/saved in the branch `7-dispute-2`\./);
});

test('a reviewer that repeats a settled finding sends it back to the fixer until the review budget runs out', async (t) => {
  const target = await harness(t, {
    config: { maxPreApprovalReviewRounds: 2, maxPostApprovalReviewRounds: 2 },
    verdicts: [changes('Show the test fail.'), changes('Show the test fail.')],
    fixerText: [RESOLVED, RESOLVED],
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('review budget');
  expect(roles(target)).toStrictEqual([
    'qa',
    'implementer',
    'reviewer',
    'fixer',
    'reviewer',
    'fixer',
  ]);
});
