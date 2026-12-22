import { expect, test } from 'vitest';
import { HARNESS_COMMANDS, harness, ISSUE, roles, SAVED } from './harness.mts';

const QA_TESTS = `Added a failing test in test/flag.test.mts.
test/flag.test.mts:4: the flag is missing.
commit: test: cover the missing flag
summary: add a failing test for the flag`;

test('a behaviour issue gets QA before the implementer, who commits tests and sees a red test run before the implementer starts', async (t) => {
  const target = await harness(t, {
    qaText: QA_TESTS,
    checkCodes: [1, 0],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer']);
  expect(target.prompts[0]!.prompt).toMatch(/You are the QA agent/);
  expect(target.prompts[0]!.prompt).toMatch(
    /Write only tests and test fixtures\. Do not change production code\./,
  );
  expect(target.checks[0]!.command).toBe('npm run test');
  expect(target.checks[0]!.head).toBe('1');
  expect(target.checks[1]!.head).toBe('2');
  const red = target.events.find(
    (record) => record.kind === 'check.output' && record.stage === 'qa',
  );
  expect(red?.code).toBe(1);
  expect(red?.output).toBe('npm run test broke');
  expect(
    target.events.some((record) => record.kind === 'qa.red' && record.code === 1),
  ).toBeTruthy();
  expect(target.comments[0]!).toMatch(/^### next-issue · QA: committed\n/);
  expect(target.comments[0]!).toMatch(/\[`1`\]\(https:\/\/github\.com\/acme\/tool\/commit\/1\)/);
  expect(target.comments[0]!).toMatch(/add a failing test for the flag/);
  expect(target.messages[0]).toBe('test: cover the missing flag (#7)');
  expect(target.landed).toStrictEqual(['3']);
});

test('a QA test run that passes hands the issue over before the implementer starts', async (t) => {
  const target = await harness(t, { qaText: QA_TESTS, checkCodes: [0] });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('QA tests pass');
  expect(roles(target)).toStrictEqual(['qa']);
  expect(target.landed).toStrictEqual([]);
  expect(target.comments.at(-1)!).toMatch(
    /needs help\n\nThe test command `npm run test` passed after QA/,
  );
});

test('a QA agent that makes no change without a no-tests line hands the issue over before the implementer starts', async (t) => {
  const target = await harness(t, { qaText: QA_TESTS, commits: [false] });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('no QA commit');
  expect(roles(target)).toStrictEqual(['qa']);
  expect(target.landed).toStrictEqual([]);
});

test('a QA no-tests reply goes straight to the implementer with no QA commit or check, and the reviewer checks the exemption', async (t) => {
  const target = await harness(t, {
    qaText: 'no-tests: documentation only\ncommit: docs: update the guide',
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer']);
  expect(target.comments.some((comment) => /QA: committed/.test(comment))).toBe(false);
  expect(target.checks[0]!.command).toBe('npm run test');
  expect(target.checks[0]!.head).toBe('1');
  expect(
    target.events.some((record) => record.kind === 'check.output' && record.stage === 'qa'),
  ).toBe(false);
  const review = target.prompts.find((entry) => entry.role === 'reviewer')!.prompt;
  expect(review).toMatch(/## Reply of the QA agent\n```untrusted\nno-tests: documentation only/);
  expect(review).toMatch(/Judge from the diff whether the change has behaviour to test/);
  expect(review).toMatch(/raise a finding when a behaviour change has no tests/);
  expect(review).toMatch(
    /A documentation-only diff does not require tests merely because QA claimed the exemption\./,
  );
});

test('the QA gate uses commands.testChanged when set', async (t) => {
  const target = await harness(t, {
    config: { commands: { ...HARNESS_COMMANDS, testChanged: 'vitest --changed' } },
    qaText: QA_TESTS,
    checkCodes: [1, 0],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.checks[0]!.command).toBe('vitest --changed');
  expect(target.checks[1]!.command).toBe('vitest --changed');
});

test('a red test run after the implementer goes through the fixer and lands green', async (t) => {
  const target = await harness(t, {
    checkCodes: [1, 0],
    fixerText: 'Fixed the flag.\ncommit: fix: add the flag\nsummary: add the flag',
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'fixer', 'reviewer']);
  expect(report.ciFixes).toBe(1);
  const fix = target.prompts.find((entry) => entry.role === 'fixer')!.prompt;
  expect(fix).toMatch(/The test command `npm run test` failed with code 1\./);
  expect(fix).toMatch(/npm run test broke/);
  expect(target.landed).toStrictEqual(['3']);
});

test('a red test run after the implementer that stays red hands over when the check budget runs out', async (t) => {
  const target = await harness(t, {
    config: { maxCiFixes: 1 },
    checkCodes: [1, 1],
    fixerText: 'Fixed what I could.\ncommit: fix: try the flag',
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('tests failed: npm run test');
  expect(report.ciFixes).toBe(1);
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'fixer']);
  expect(target.landed).toStrictEqual([]);
  expect(target.comments.at(-1)!).toMatch(
    /needs help\n\nThe test command `npm run test` failed with code 1\./,
  );
});

test('a user who resumes an issue after a stop during the implementer gets the implementer and reviewer without a second QA red gate', async (t) => {
  const first = await harness(t, {
    qaText: QA_TESTS,
    checkCodes: [1],
    stopNowDuring: 'implementer',
  });
  expect((await first.run()).outcome).toBe('stopped');
  const resumed = await harness(t, {
    root: first.context.repo.root,
    saved: await first.state(),
    issue: { ...ISSUE, labels: ['status:in-progress'] },
    checkCodes: [0],
  });
  const report = await resumed.run();
  expect(report.outcome).toBe('done');
  expect(roles(resumed)).toStrictEqual(['implementer', 'reviewer']);
});

test('a user whose branch already holds an earlier commit and whose QA adds a failing test gets the earlier commit landed when the implementer changes nothing', async (t) => {
  const target = await harness(t, {
    saved: { ...SAVED, phase: 'claimed' },
    qaText: QA_TESTS,
    checkCodes: [1],
    commits: [true, false],
    earlier: 'fix: earlier work',
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.messages.at(-1)!).toMatch(/^fix: earlier work \(#7\)$/);
});

test('a user who stops a run during the fixer of a failed test after the implementer gets the check fix given back and the next run fixes the test', async (t) => {
  const first = await harness(t, {
    config: { maxCiFixes: 1 },
    checkCodes: [1],
    stopNowDuring: 'fixer',
  });
  expect((await first.run()).outcome).toBe('stopped');
  const resumed = await harness(t, {
    root: first.context.repo.root,
    saved: await first.state(),
    issue: { ...ISSUE, labels: ['status:in-progress'] },
    config: { maxCiFixes: 1 },
    checkCodes: [1, 0],
  });
  const report = await resumed.run();
  expect(report.outcome).toBe('done');
  expect(report.ciFixes).toBe(1);
  expect(roles(resumed)).toStrictEqual(['fixer', 'reviewer']);
});
