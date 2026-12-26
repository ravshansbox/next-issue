import { expect, type TestContext, test } from 'vitest';
import { type Harness, HARNESS_COMMANDS, harness, ISSUE, type Plan, roles } from './harness.mts';

const COMMANDS = { ...HARNESS_COMMANDS, testChanged: 'vitest --changed' };

const GUIDANCE = 'The test must pass --json. That output is the broken one.';

const QA_COMMIT = 'commit: test: cover the flag';

const QUESTIONS = 'question: 1. Which name? a) --fast b) --quick. I recommend b.';

async function handedOver(
  t: TestContext,
  plan: Plan,
): Promise<{ first: Harness; reason: string | undefined }> {
  const first = await harness(t, { qaText: QA_COMMIT, ...plan });
  const report = await first.run();
  return { first, reason: report.reason };
}

async function retry(
  t: TestContext,
  first: Harness,
  { answer, config, commits }: { answer?: string; config?: Plan['config']; commits?: boolean[] },
): Promise<Harness> {
  const resumed = await harness(t, {
    root: first.context.repo.root,
    issue: {
      ...ISSUE,
      labels: answer === undefined ? ['status:todo'] : ['status:todo', 'status:needs-human'],
    },
    ...(config === undefined ? {} : { config }),
    ...(commits === undefined ? {} : { commits }),
    head: 1,
    thread: [
      { author: 'maintainer', body: first.comments.at(-1)! },
      ...(answer === undefined ? [] : [{ author: 'maintainer', body: answer }]),
    ],
    qaText: 'commit: test: cover the flag with --json',
  });
  resumed.context.ports.runCheck = async (command) => {
    const red = command === COMMANDS.testChanged && !roles(resumed).includes('implementer');
    return { code: red ? 1 : 0, output: '', timedOut: false };
  };
  return resumed;
}

const ANSWERED: Array<[string, Plan['checkCodes']]> = [
  ['QA tests pass', [0]],
  ['QA test timeout', ['timeout']],
];

for (const [reason, checkCodes] of ANSWERED) {
  test(`a user who answers a ${reason} hand-over with guidance sees the QA agent get that guidance and the change land`, async (t) => {
    const handed = await handedOver(t, { config: { commands: COMMANDS }, checkCodes });
    expect(handed.reason).toBe(reason);

    const resumed = await retry(t, handed.first, {
      answer: GUIDANCE,
      config: { commands: COMMANDS },
    });
    const report = await resumed.run();

    expect(roles(resumed)).toStrictEqual(['qa', 'implementer', 'reviewer']);
    expect(resumed.prompts[0]!.prompt).toContain(GUIDANCE);
    expect(report.outcome).toBe('done');
  });
}

test('a user who only takes the needs-human label off a QA test timeout hand-over sees the saved tests run again and the change land with no second QA call', async (t) => {
  const handed = await handedOver(t, {
    config: { commands: COMMANDS },
    checkCodes: ['timeout'],
  });

  const resumed = await retry(t, handed.first, { config: { commands: COMMANDS } });
  const report = await resumed.run();

  expect(roles(resumed)).toStrictEqual(['implementer', 'reviewer']);
  expect(report.outcome).toBe('done');
});

const STILL_UNFIXED: Array<[string, { code: number; timedOut: boolean }]> = [
  ['QA tests pass', { code: 0, timedOut: false }],
  ['QA test timeout', { code: 143, timedOut: true }],
];

for (const [reason, result] of STILL_UNFIXED) {
  test(`a user whose answer makes the QA agent change nothing sees a ${reason} hand-over and, after taking the needs-human label off, the change land with no further QA call`, async (t) => {
    const handed = await handedOver(t, {
      config: { commands: COMMANDS },
      checkCodes: ['timeout'],
    });
    const unchanged = await retry(t, handed.first, {
      answer: 'The machine was slow, try again.',
      config: { commands: COMMANDS },
      commits: [false],
    });
    unchanged.context.ports.runCheck = async () => ({ ...result, output: '' });
    expect((await unchanged.run()).reason).toBe(reason);
    expect(roles(unchanged)).toStrictEqual(['qa']);

    const resumed = await retry(t, unchanged, { config: { commands: COMMANDS } });
    const report = await resumed.run();

    expect(roles(resumed)).toStrictEqual(['implementer', 'reviewer']);
    expect(report.outcome).toBe('done');
  });
}

test('a user with no commands.testChanged who answers a QA tests pass hand-over sees the QA agent get the answer and the change land', async (t) => {
  const handed = await handedOver(t, { checkCodes: [0] });
  expect(handed.reason).toBe('QA tests pass');

  const resumed = await retry(t, handed.first, { answer: GUIDANCE });
  resumed.context.ports.runCheck = async (command) => {
    const red = command === HARNESS_COMMANDS.test && !roles(resumed).includes('implementer');
    return { code: red ? 1 : 0, output: '', timedOut: false };
  };
  const report = await resumed.run();

  expect(roles(resumed)).toStrictEqual(['qa', 'implementer', 'reviewer']);
  expect(resumed.prompts[0]!.prompt).toContain(GUIDANCE);
  expect(report.outcome).toBe('done');
});

const IMPLEMENTER_QUESTIONS: Array<[string, Plan]> = [
  ['after a failing QA test run', { config: { commands: COMMANDS }, checkCodes: [1] }],
  ['with no commands.testChanged', { checkCodes: [1] }],
];

for (const [situation, plan] of IMPLEMENTER_QUESTIONS) {
  test(`a user who answers questions of the implementer ${situation} sees the implementer get the answer with no second QA call`, async (t) => {
    const handed = await handedOver(t, { ...plan, implementerText: [QUESTIONS], fresh: ISSUE });
    expect(handed.reason).toBe('questions');

    const resumed = await retry(t, handed.first, {
      answer: GUIDANCE,
      config: plan.config,
    });
    const report = await resumed.run();

    expect(roles(resumed)).toStrictEqual(['implementer', 'reviewer']);
    expect(resumed.prompts[0]!.prompt).toContain(GUIDANCE);
    expect(report.outcome).toBe('done');
  });
}
