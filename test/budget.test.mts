import { expect, test } from 'vitest';
import { changes, harness, roles } from './harness.mts';

test('the worker hands the issue to a person once the check budget runs out', async (t) => {
  const target = await harness(t, { config: { maxCiFixes: 1 }, baseChecks: ['fail', 'fail'] });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('check budget');
  expect(report.ciFixes).toBe(1);
  expect(target.labels.at(-1)?.label).toBe('status:needs-human');
  expect(target.comments.at(-1)!).toMatch(
    /needs help\n\nThe checks on main failed and the limit of 1 check fixes/,
  );
  expect((await target.state())?.phase).toBe('review');
});

test('the worker stops before the first check fix when the check budget is zero', async (t) => {
  const target = await harness(t, { config: { maxCiFixes: 0 }, baseChecks: ['fail'] });
  const report = await target.run();
  expect(report.reason).toBe('check budget');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer']);
});

test('the worker hands the issue to a person once the review budget runs out', async (t) => {
  const target = await harness(t, {
    config: { maxReviewRounds: 1 },
    verdicts: [changes('The count is wrong.')],
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('review budget');
  expect(report.reviewRounds).toBe(1);
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer', 'fixer']);
});

test('a reviewer that repeats the findings of an earlier round starts another fix round until the review budget runs out', async (t) => {
  const target = await harness(t, {
    config: { maxReviewRounds: 2 },
    verdicts: [changes('The count is wrong.'), changes('The count is wrong.')],
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('review budget');
  expect(report.reviewRounds).toBe(2);
  expect(roles(target)).toStrictEqual([
    'qa',
    'implementer',
    'reviewer',
    'fixer',
    'reviewer',
    'fixer',
  ]);
});
