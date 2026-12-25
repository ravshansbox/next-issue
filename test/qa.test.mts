import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { PORTS } from '../src/worker/ports.mts';
import {
  type Harness,
  HARNESS_COMMANDS,
  harness,
  ISSUE,
  type Plan,
  roles,
  SAVED,
} from './harness.mts';

const CHANGED_COMMANDS = { ...HARNESS_COMMANDS, testChanged: 'vitest --changed' };

const QA_TESTS = `Added a failing test in test/flag.test.mts.
test/flag.test.mts:4: the flag is missing.
commit: test: cover the missing flag
summary: add a failing test for the flag`;

const RED_OUTPUT = `${CHANGED_COMMANDS.testChanged} broke`;

const SEEN_FAILING = /comes? from the tests? of (the|this) issue|harness (ran|saw)\b[^.]*\bfail/i;

function promptOf(target: Harness, role: string): string {
  return target.prompts.find((entry) => entry.role === role)!.prompt;
}

function untrustedBlocks(prompt: string): string[] {
  return [...prompt.matchAll(/^(`{3,})untrusted\n([\s\S]*?)\n\1$/gm)].map((match) => match[2]!);
}

test('a user whose config sets commands.testChanged and whose behaviour issue gets QA sees the failing test run before the implementer starts and the change land green', async (t) => {
  const target = await harness(t, {
    config: { commands: CHANGED_COMMANDS },
    qaText: QA_TESTS,
    checkCodes: [1, 0],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer']);
  expect(target.checks[0]!.command).toBe('vitest --changed');
  expect(target.checks[0]!.head).toBe('1');
  expect(target.checks[1]!.head).toBe('2');
  const red = target.events.find(
    (record) => record.kind === 'check.output' && record.stage === 'qa',
  );
  expect(red?.code).toBe(1);
  expect(red?.output).toBe('vitest --changed broke');
  expect(
    target.events.some((record) => record.kind === 'qa.red' && record.code === 1),
  ).toBeTruthy();
  expect(target.comments[0]!).toMatch(/^### next-issue · QA: committed\n/);
  expect(target.comments[0]!).toMatch(/\[`1`\]\(https:\/\/github\.com\/acme\/tool\/commit\/1\)/);
  expect(target.comments[0]!).toMatch(/add a failing test for the flag/);
  expect(target.messages[0]).toBe('test: cover the missing flag (#7)');
  expect(target.landed).toStrictEqual(['3']);
});

test('a user whose config has no commands.testChanged sees commands.test fail before the implementer starts and pass before the review and the push', async (t) => {
  const target = await harness(t, { qaText: QA_TESTS, checkCodes: [1, 0] });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer']);
  expect(target.checks.map((entry) => entry.command)).toStrictEqual([
    HARNESS_COMMANDS.test,
    HARNESS_COMMANDS.test,
    HARNESS_COMMANDS.typecheck,
    HARNESS_COMMANDS.lint,
    HARNESS_COMMANDS.test,
  ]);
  expect(
    target.events.filter((record) => record.kind === 'check.output').map((record) => record.stage),
  ).toStrictEqual(['qa', 'implementer', undefined, undefined, undefined]);
  expect(target.events.some((record) => record.kind === 'qa.red')).toBe(true);
  for (const role of ['qa', 'implementer', 'reviewer']) {
    expect(promptOf(target, role)).not.toMatch(/do not run tests locally/i);
  }
  expect(promptOf(target, 'qa')).toContain(`Run \`${HARNESS_COMMANDS.test}\``);
  expect(untrustedBlocks(promptOf(target, 'implementer'))).toContain('npm run test broke');
  expect(untrustedBlocks(promptOf(target, 'reviewer'))).toContain('npm run test broke');
});

test('a user whose config has no commands.testChanged sees the issue handed over when commands.test passes after QA', async (t) => {
  const target = await harness(t, { qaText: QA_TESTS, checkCodes: [0] });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('QA tests pass');
  expect(roles(target)).toStrictEqual(['qa']);
  expect(target.landed).toStrictEqual([]);
  expect(target.comments.at(-1)!).toMatch(/The test command `npm run test` passed after QA/);
});

test('a user whose config has no commands.testChanged sees a failing commands.test after the implementer fixed before the review', async (t) => {
  const target = await harness(t, {
    checkCodes: [1, 0],
    fixerText: 'Fixed the flag.\ncommit: fix: add the flag',
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'fixer', 'reviewer']);
  expect(promptOf(target, 'fixer')).toMatch(/`npm run test` failed/);
  expect(promptOf(target, 'fixer')).not.toMatch(/do not run tests locally/i);
});

test('a user whose config sets commands.testChanged and whose issue gets a passing QA test run sees the issue handed over before the implementer starts', async (t) => {
  const target = await harness(t, {
    config: { commands: CHANGED_COMMANDS },
    qaText: QA_TESTS,
    checkCodes: [0],
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('QA tests pass');
  expect(roles(target)).toStrictEqual(['qa']);
  expect(target.landed).toStrictEqual([]);
  expect(target.comments.at(-1)!).toMatch(
    /needs help\n\nThe test command `vitest --changed` passed after QA/,
  );
});

test('a user whose QA agent makes no change without a no-tests line sees the issue handed over before the implementer starts', async (t) => {
  const target = await harness(t, { qaText: QA_TESTS, commits: [false] });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('no QA commit');
  expect(roles(target)).toStrictEqual(['qa']);
  expect(target.landed).toStrictEqual([]);
});

test('a user whose QA agent replies no-tests sees the implementer and reviewer run with no QA commit and no QA test run while commands.test runs as the local test check', async (t) => {
  const target = await harness(t, {
    qaText: 'no-tests: documentation only\ncommit: docs: update the guide',
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer']);
  expect(target.comments.some((comment) => /QA: committed/.test(comment))).toBe(false);
  expect(target.checks.map((entry) => entry.command)).toStrictEqual([
    HARNESS_COMMANDS.test,
    HARNESS_COMMANDS.typecheck,
    HARNESS_COMMANDS.lint,
    HARNESS_COMMANDS.test,
  ]);
  expect(
    target.events.some((record) => record.kind === 'check.output' && record.stage === 'qa'),
  ).toBe(false);
});

test('a user whose config sets commands.testChanged sees the QA gate and the implementer check run that command', async (t) => {
  const target = await harness(t, {
    config: { commands: CHANGED_COMMANDS },
    qaText: QA_TESTS,
    checkCodes: [1, 0],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.checks[0]!.command).toBe('vitest --changed');
  expect(target.checks[1]!.command).toBe('vitest --changed');
});

test('a user whose configured testChanged run fails after the implementer sees the fixer commit and the change land green', async (t) => {
  const target = await harness(t, {
    config: { commands: CHANGED_COMMANDS },
    checkCodes: [1, 0],
    fixerText: 'Fixed the flag.\ncommit: fix: add the flag\nsummary: add the flag',
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'fixer', 'reviewer']);
  expect(report.ciFixes).toBe(1);
  expect(target.landed).toStrictEqual(['3']);
});

test('a user whose configured testChanged run stays red after the implementer sees the issue handed over when the check budget runs out', async (t) => {
  const target = await harness(t, {
    config: { maxCiFixes: 1, commands: CHANGED_COMMANDS },
    checkCodes: [1, 1],
    fixerText: 'Fixed what I could.\ncommit: fix: try the flag',
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('tests failed: vitest --changed');
  expect(report.ciFixes).toBe(1);
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'fixer']);
  expect(target.landed).toStrictEqual([]);
  expect(target.comments.at(-1)!).toMatch(
    /needs help\n\nThe test command `vitest --changed` failed with code 1\./,
  );
});

test('a user who resumes an issue after a stop during the implementer gets the implementer and reviewer without a second QA red gate', async (t) => {
  const first = await harness(t, {
    config: { commands: CHANGED_COMMANDS },
    qaText: QA_TESTS,
    checkCodes: [1],
    stopNowDuring: 'implementer',
  });
  expect((await first.run()).outcome).toBe('stopped');
  const resumed = await harness(t, {
    root: first.context.repo.root,
    saved: await first.state(),
    issue: { ...ISSUE, labels: ['status:in-progress'] },
    config: { commands: CHANGED_COMMANDS },
    checkCodes: [0],
  });
  const report = await resumed.run();
  expect(report.outcome).toBe('done');
  expect(roles(resumed)).toStrictEqual(['implementer', 'reviewer']);
});

test('a user whose branch already holds an earlier commit and whose QA adds a failing test gets the earlier commit landed when the implementer changes nothing', async (t) => {
  const target = await harness(t, {
    config: { commands: CHANGED_COMMANDS },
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
    config: { maxCiFixes: 1, commands: CHANGED_COMMANDS },
    checkCodes: [1],
    stopNowDuring: 'fixer',
  });
  expect((await first.run()).outcome).toBe('stopped');
  const resumed = await harness(t, {
    root: first.context.repo.root,
    saved: await first.state(),
    issue: { ...ISSUE, labels: ['status:in-progress'] },
    config: { maxCiFixes: 1, commands: CHANGED_COMMANDS },
    checkCodes: [1, 0],
  });
  const report = await resumed.run();
  expect(report.outcome).toBe('done');
  expect(report.ciFixes).toBe(1);
  expect(roles(resumed)).toStrictEqual(['fixer', 'reviewer']);
});

test('a user whose issue carries the no-failing-test label sees the implementer and reviewer run with no QA agent while the usual test and local checks still run', async (t) => {
  const target = await harness(t, {
    config: { commands: CHANGED_COMMANDS },
    issue: { ...ISSUE, labels: ['status:todo', 'no-failing-test'] },
    checkCodes: [0, 0, 0, 0],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual(['implementer', 'reviewer']);
  expect(target.checks.map((entry) => entry.command)).toStrictEqual([
    CHANGED_COMMANDS.testChanged,
    CHANGED_COMMANDS.typecheck,
    CHANGED_COMMANDS.lint,
    CHANGED_COMMANDS.testChanged,
  ]);
  expect(
    target.events.some((record) => record.kind === 'check.output' && record.stage === 'qa'),
  ).toBe(false);
  expect(target.events.some((record) => record.kind === 'qa.red')).toBe(false);
  expect(target.comments.some((comment) => /QA: committed/.test(comment))).toBe(false);
  const reviewer = target.prompts.find((entry) => entry.role === 'reviewer')!.prompt;
  expect(reviewer).toMatch(/no-failing-test|no failing test|failing-test prerequisite/i);
  expect(reviewer).toMatch(/behaviour change/i);
  expect(reviewer).toMatch(/raise a finding/i);
});

test('a user whose unlabelled issue gets a no-tests QA reply with commands.testChanged sees no QA test run while the implementer test run and local checks still run', async (t) => {
  const target = await harness(t, {
    config: { commands: CHANGED_COMMANDS },
    qaText: 'no-tests: test maintenance, the tests themselves are the deliverable',
    checkCodes: [0, 0, 0, 0],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer']);
  expect(target.checks.map((entry) => entry.command)).toStrictEqual([
    CHANGED_COMMANDS.testChanged,
    CHANGED_COMMANDS.typecheck,
    CHANGED_COMMANDS.lint,
    CHANGED_COMMANDS.testChanged,
  ]);
  expect(
    target.events.some((record) => record.kind === 'check.output' && record.stage === 'qa'),
  ).toBe(false);
  expect(target.comments.some((comment) => /QA: committed/.test(comment))).toBe(false);
  const reviewer = target.prompts.find((entry) => entry.role === 'reviewer')!.prompt;
  expect(reviewer).toMatch(/no-tests/i);
  expect(reviewer).toMatch(/raise a finding/i);
});

test('a user whose QA test run fails gets the implementer and the reviewer the end of its output, within logMaxChars and in an untrusted fence', async (t) => {
  const command = 'sh ../red.sh';
  const target = await harness(t, {
    config: { logMaxChars: 200, commands: { ...HARNESS_COMMANDS, testChanged: command } },
    qaText: QA_TESTS,
  });
  const root = target.context.repo.root;
  await mkdir(join(root, 'worktree'), { recursive: true });
  await writeFile(
    join(root, 'red.sh'),
    [
      'test -f ../passes && exit 0',
      'touch ../passes',
      'echo START-OF-OUTPUT',
      "printf '%0400d\\n' 0",
      "echo '```'",
      'echo END-OF-OUTPUT',
      'exit 1',
    ].join('\n'),
  );
  const { ports } = target.context;
  const runCheck = ports.runCheck;
  ports.runCheck = (...args) => (args[0] === command ? PORTS.runCheck(...args) : runCheck(...args));
  const report = await target.run();
  expect(report.outcome).toBe('done');
  for (const role of ['implementer', 'reviewer']) {
    const block = untrustedBlocks(promptOf(target, role)).find((entry) =>
      entry.includes('END-OF-OUTPUT'),
    );
    expect(block, role).toContain('```\nEND-OF-OUTPUT');
    expect(block!.length, role).toBeLessThanOrEqual(200);
    expect(promptOf(target, role), role).not.toContain('START-OF-OUTPUT');
  }
});

test('a user whose QA test run fails sees the reviewer asked whether that failure comes from the tests of the issue, not for a failing run of the implementer', async (t) => {
  const target = await harness(t, {
    config: { commands: CHANGED_COMMANDS },
    qaText: QA_TESTS,
    checkCodes: [1, 0],
  });
  expect((await target.run()).outcome).toBe('done');
  const reviewer = promptOf(target, 'reviewer');
  expect(reviewer).toMatch(/comes? from the tests? of (the|this) issue/i);
  expect(reviewer).not.toMatch(/reply of the implementer has no failing run/i);
});

test('a user who resumes an issue stopped after the failing QA test run gets the implementer and the reviewer that output', async (t) => {
  const first = await harness(t, {
    config: { commands: CHANGED_COMMANDS },
    qaText: QA_TESTS,
    checkCodes: [1],
    stopNowDuring: 'implementer',
  });
  expect((await first.run()).outcome).toBe('stopped');
  const resumed = await harness(t, {
    root: first.context.repo.root,
    saved: await first.state(),
    issue: { ...ISSUE, labels: ['status:in-progress'] },
    config: { commands: CHANGED_COMMANDS },
  });
  expect((await resumed.run()).outcome).toBe('done');
  for (const role of ['implementer', 'reviewer']) {
    expect(untrustedBlocks(promptOf(resumed, role)), role).toContain(RED_OUTPUT);
  }
});

test('a user whose implementer says the issue is already done after a failing QA test run gets a reviewer told of that output and of the QA commit that does not land', async (t) => {
  const target = await harness(t, {
    config: { commands: CHANGED_COMMANDS },
    qaText: QA_TESTS,
    checkCodes: [1],
    commits: [true, false],
    implementerText: ['done: the flag is already read.'],
  });
  expect((await target.run()).outcome).toBe('done');
  const reviewer = promptOf(target, 'reviewer');
  expect(reviewer).toMatch(/already done on the base/);
  expect(untrustedBlocks(reviewer)).toContain(RED_OUTPUT);
  expect(reviewer).toMatch(/comes? from the tests? of (the|this) issue/i);
  expect(reviewer).toMatch(/worktree holds the base branch (plus|and)\b[^.]*\bQA\b/i);
  expect(reviewer).toMatch(/\b(does|will) not land\b/i);
  expect(target.landed).toStrictEqual([]);
});

const UNSEEN: Array<[string, Plan]> = [
  ['QA agent replies no-tests', { config: { commands: CHANGED_COMMANDS } }],
  [
    'issue carries the no-failing-test label',
    {
      config: { commands: CHANGED_COMMANDS },
      issue: { ...ISSUE, labels: ['status:todo', 'no-failing-test'] },
    },
  ],
];

for (const [situation, plan] of UNSEEN) {
  test(`a user whose ${situation} gets no agent told that the harness saw a failing run`, async (t) => {
    const target = await harness(t, plan);
    expect((await target.run()).outcome).toBe('done');
    for (const { role, prompt } of target.prompts) {
      expect(prompt, role).not.toMatch(SEEN_FAILING);
    }
  });
}
