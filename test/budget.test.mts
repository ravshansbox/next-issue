import { expect, test } from 'vitest';
import { APPROVE, changes, harness, ISSUE, minor, type Plan, roles } from './harness.mts';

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
    config: { maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 1 },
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
    config: { maxPreApprovalReviewRounds: 2, maxPostApprovalReviewRounds: 2 },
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

const FAILS_AFTER_APPROVAL: Plan = { checkCodes: [0, 1] };

function reviews(target: { prompts: Array<{ role: string }> }): number {
  return target.prompts.filter((entry) => entry.role === 'reviewer').length;
}

test('a user whose change gets new requests for changes after approval gets the issue handed over after three more review rounds by default', async (t) => {
  const target = await harness(t, {
    ...FAILS_AFTER_APPROVAL,
    config: { maxPreApprovalReviewRounds: 1 },
    verdicts: [APPROVE, changes('One.'), changes('Two.'), changes('Three.'), APPROVE],
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('review budget');
  expect(reviews(target)).toBe(4);
  expect(target.comments.at(-1)!).toMatch(/limit of 3 review rounds?[^\n]*after approval/);
  expect(target.landed).toStrictEqual([]);
});

test('a user whose change is never approved reads in the hand-over the limit that applies before approval', async (t) => {
  const target = await harness(t, {
    config: { maxPreApprovalReviewRounds: 2, maxPostApprovalReviewRounds: 4 },
    verdicts: [changes('One.'), changes('Two.'), APPROVE],
  });
  const report = await target.run();
  expect(report.reason).toBe('review budget');
  expect(reviews(target)).toBe(2);
  expect(target.comments.at(-1)!).toMatch(/limit of 2 review rounds?[^\n]*before approval/);
});

test('a user whose approved change gets only minor findings in the last post-approval round sees it landed', async (t) => {
  const target = await harness(t, {
    ...FAILS_AFTER_APPROVAL,
    config: { maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 2 },
    verdicts: [APPROVE, minor('One.'), minor('Two.')],
  });
  const report = await target.run();
  expect(report.outcome, report.reason).toBe('done');
  expect(reviews(target)).toBe(3);
  expect(target.landed).toHaveLength(1);
});

test('a person who answers a hand-over gets the issue retried with both review budgets reset', async (t) => {
  const config = { maxPreApprovalReviewRounds: 2, maxPostApprovalReviewRounds: 2 };
  const first = await harness(t, {
    ...FAILS_AFTER_APPROVAL,
    config,
    verdicts: [APPROVE, changes('One.'), changes('Two.')],
  });
  expect((await first.run()).reason).toBe('review budget');
  const saved = (await first.state())!;
  const next = await harness(t, {
    root: first.context.repo.root,
    issue: { ...ISSUE, labels: [] },
    saved,
    config,
    thread: [
      {
        author: 'bot',
        body: first.comments.at(-1)!,
        createdAt: '2026-01-02T00:00:00Z',
      },
      { author: 'maintainer', body: 'Try again.', createdAt: '2026-01-03T00:00:00Z' },
    ],
    writers: ['bot'],
    verdicts: [changes('Three.'), APPROVE],
  });
  const report = await next.run();
  expect(report.outcome, report.reason).toBe('done');
  expect(reviews(next)).toBe(2);
});

test('a user who upgrades with an approved change in progress gets a later review counted after approval instead of a hand-over', async (t) => {
  const target = await harness(t, {
    issue: { ...ISSUE, labels: ['status:in-progress'] },
    saved: {
      issue: 7,
      phase: 'approved',
      branch: '7',
      approvedHead: 'a-commit-before-the-one-of-a-person',
      ciFixes: 0,
      reviewRounds: 5,
      reviewLog: [],
    },
    verdicts: [APPROVE],
  });
  const report = await target.run();
  expect(report.outcome, report.reason).toBe('done');
  expect(reviews(target)).toBe(1);
});
