import { expect, test } from 'vitest';
import { APPROVE, changes, harness, roles } from './harness.mts';

const DISPUTE = 'unrelated: the count follows the convention in CONTRIBUTING.md';
const DISPUTED = { verdicts: [changes('The count is wrong.'), APPROVE], fixerText: [DISPUTE] };

test('a fixer that reports an unrelated failure on main hands over without a commit', async (t) => {
  const target = await harness(t, {
    baseChecks: ['fail'],
    fixerText: 'unrelated: product-inventories fails on main too, the diff does not touch it',
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('unrelated failure');
  expect(target.landed).toStrictEqual(['2']);
  expect(target.closed).toStrictEqual([]);
  expect(target.comments.at(-1)!).toMatch(
    /a reason this change did not cause: product-inventories fails on main too/,
  );
});

test('a fixer that disputes a finding keeps the round going', async (t) => {
  const target = await harness(t, {
    ...DISPUTED,
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer', 'fixer', 'reviewer']);
  expect(target.comments[2]!).toMatch(
    /### next-issue · Fixer: no change\n\nthe count follows the convention/,
  );
});

test('a fixer that disputes and leaves a change hands the issue to a person', async (t) => {
  const target = await harness(t, {
    fixerWrites: true,
    ...DISPUTED,
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('dispute with changes');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer', 'fixer']);
  expect(target.comments.at(-1)!).toMatch(
    /disputed the findings: the count follows the convention in CONTRIBUTING.md The fixer left a change behind;/,
  );
});

test('a fixer that fixes the finding and writes a placeholder unrelated line keeps its fix', async (t) => {
  const target = await harness(t, {
    fixerWrites: true,
    verdicts: [changes('The count is wrong.'), APPROVE],
    fixerText: ['Fixed the count.\nunrelated: none\ncommit: fix: correct the count'],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer', 'fixer', 'reviewer']);
  expect(target.asides).toStrictEqual([]);
});

test('a fixer that fixes the finding and writes a placeholder resolved line keeps its fix', async (t) => {
  const target = await harness(t, {
    fixerWrites: true,
    verdicts: [changes('The count is wrong.'), APPROVE],
    fixerText: ['Fixed the count.\nresolved: none\ncommit: fix: correct the count'],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer', 'fixer', 'reviewer']);
  expect(target.asides).toStrictEqual([]);
});

test('a finished issue gets the dispute branches of an earlier run deleted', async (t) => {
  const target = await harness(t, { disputes: ['7-dispute-3'] });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.deleted).toStrictEqual(['7', '7-dispute-3']);
});

test('a review fixer that disputes and leaves edits gets them saved in a dispute branch that the hand-over names', async (t) => {
  const target = await harness(t, {
    fixerWrites: true,
    ...DISPUTED,
  });
  const report = await target.run();
  expect(report.reason).toBe('dispute with changes');
  expect(target.saves).toBe(1);
  expect(target.asides).toStrictEqual([{ target: '1', aside: '7-dispute-2' }]);
  expect(target.head()).toBe('1');
  expect(target.comments.at(-1)!).toMatch(
    /The fixer left a change behind; it is saved in the branch `7-dispute-2`\./,
  );
});

test('the next reviewer reads the dispute of the fixer', async (t) => {
  const target = await harness(t, {
    ...DISPUTED,
  });
  await target.run();
  const second = target.prompts.filter((entry) => entry.role === 'reviewer')[1]!.prompt;
  expect(second).toMatch(
    /The fixer disputed every finding of this round:\n```untrusted\nthe count follows the convention in CONTRIBUTING\.md/,
  );
});

test('a reviewer that holds to a disputed finding sends it back to the fixer until the review budget runs out', async (t) => {
  const target = await harness(t, {
    config: { maxReviewRounds: 2 },
    verdicts: [changes('The count is wrong.'), changes('The count is wrong.')],
    fixerText: [DISPUTE, DISPUTE],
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

test('a check fixer that reports an unrelated failure on main and leaves edits gets them saved in a dispute branch that the hand-over names', async (t) => {
  const target = await harness(t, {
    fixerWrites: true,
    baseChecks: ['fail'],
    fixerText: 'unrelated: product-inventories fails on main too, the diff does not touch it',
  });
  const report = await target.run();
  expect(report.reason).toBe('unrelated failure');
  expect(target.saves).toBe(1);
  expect(target.asides).toStrictEqual([{ target: '2', aside: '7-dispute-3' }]);
  expect(target.comments.at(-1)!).toMatch(
    /The fixer left a change behind; it is saved in the branch `7-dispute-3`\./,
  );
});

test('a check fixer that changes HEAD gets a hand-over without a revert or another push', async (t) => {
  const target = await harness(t, {
    selfCommit: 'fixer',
    baseChecks: ['fail'],
    fixerText: 'unrelated: product-inventories fails on main too, the diff does not touch it',
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('agent changed HEAD');
  expect(report.halt).toBe(true);
  expect(target.head()).toBe('3');
  expect(target.asides).toStrictEqual([]);
  expect(target.landed).toStrictEqual(['2']);
  expect(target.pushed.some(({ head }) => head === '3')).toBe(false);
  expect(target.comments.at(-1)!).toMatch(/The fixer changed HEAD/);
});

test('a check fixer that reports an unrelated failure on main and leaves nothing gets a hand-over that names no branch', async (t) => {
  const target = await harness(t, {
    baseChecks: ['fail'],
    fixerText: 'unrelated: product-inventories fails on main too, the diff does not touch it',
  });
  await target.run();
  expect(target.asides).toStrictEqual([]);
  expect(target.comments.at(-1)!).not.toMatch(/dispute|left a change/);
});

const REFUSED = {
  fixerWrites: true,
  baseChecks: ['fail' as const],
  baseLogs: 'not ok 3 - /home/runner/work/tool/tool/test/local-checks.test.mts:126:5',
  changedFiles: ['test/local-checks.test.mts'],
  fixerText: 'unrelated: local-checks.test.mts is a known flaky test',
};

test('a check fixer whose unrelated claim is refused after it leaves edits gets a hand-over at the end of the budget that names the dispute branch', async (t) => {
  const target = await harness(t, { ...REFUSED, config: { maxCiFixes: 1 } });
  const report = await target.run();
  expect(report.reason).toBe('check budget');
  expect(target.asides).toStrictEqual([{ target: '2', aside: '7-dispute-3' }]);
  expect(target.comments.at(-1)!).toMatch(
    /The fixer left a change behind; it is saved in the branch `7-dispute-3`\./,
  );
});

test('a check fixer whose unrelated claims are refused in two rounds gets a hand-over that names the dispute branch of each round', async (t) => {
  const target = await harness(t, { ...REFUSED, config: { maxCiFixes: 2 } });
  await target.run();
  expect(target.asides.map((entry) => entry.aside)).toStrictEqual(['7-dispute-3', '7-dispute-4']);
  expect(target.comments.at(-1)!).toMatch(
    /The fixer left changes behind; they are saved in the branches `7-dispute-3` and `7-dispute-4`\./,
  );
});

test('a check fixer whose unrelated claim is refused after it leaves edits gets a hand-over that names the dispute branch when the next round adds no commit', async (t) => {
  const target = await harness(t, {
    ...REFUSED,
    fixerText: [REFUSED.fixerText, 'I looked but changed nothing.'],
    commits: [true, false],
    config: { maxCiFixes: 2 },
  });
  const report = await target.run();
  expect(report.reason).toBe('no fix commit');
  expect(target.comments.at(-1)!).toMatch(
    /The fixer added no commit for the failed checks on main\..* The fixer left a change behind; it is saved in the branch `7-dispute-3`\./,
  );
});

test('a check fixer whose unrelated claim is refused after it leaves edits gets a hand-over that names the dispute branch when its later fix fails the checks too', async (t) => {
  const target = await harness(t, {
    ...REFUSED,
    baseChecks: ['fail', 'fail'],
    fixerText: [REFUSED.fixerText, 'commit: fix: repair the test'],
    config: { maxCiFixes: 2 },
  });
  const report = await target.run();
  expect(report.reason).toBe('check budget');
  expect(target.comments.at(-1)!).toMatch(
    /The fixer left a change behind; it is saved in the branch `7-dispute-3`\./,
  );
});
