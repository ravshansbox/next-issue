import { expect, type TestContext, test } from 'vitest';
import { AccountError } from '../src/worker/agents.mts';
import { type Harness, harness, HARNESS_COMMANDS, ISSUE, type Plan, roles } from './harness.mts';

const ANSWER = 'Keep the file and test it with --json.';

const ANSWER_HEADING = 'Answer of a person to the hand-over';

const QA_COMMIT = 'commit: test: cover the flag with --json';

async function retried(
  t: TestContext,
  first: Harness,
  plan: Plan = {},
  answer: string | null = ANSWER,
): Promise<Harness> {
  const issue = {
    ...ISSUE,
    labels: answer === null ? ['status:todo'] : ['status:todo', 'status:needs-human'],
  };
  const target = await harness(t, {
    root: first.context.repo.root,
    issue,
    head: Number(first.head()),
    thread: [
      { author: 'maintainer', body: first.comments.at(-1)! },
      ...(answer === null ? [] : [{ author: 'maintainer', body: answer }]),
    ],
    ...plan,
  });
  target.context.ports.setLabel = async (_repo, _number, label) => {
    issue.labels = [label];
  };
  return target;
}

function redUntilImplemented(target: Harness): void {
  target.context.ports.runCheck = async (command) => {
    const red = command === HARNESS_COMMANDS.testChanged && !roles(target).includes('implementer');
    return { code: red ? 1 : 0, output: '', timedOut: false };
  };
}

function usageLimit(role: string): AccountError {
  return new AccountError(role, 'rate_limit', 'usage limit reached');
}

async function handedOverAfterQa(
  t: TestContext,
  checkCodes: Plan['checkCodes'] = [0],
): Promise<{ first: Harness; reason: string | undefined }> {
  const first = await harness(t, { qaText: 'commit: test: cover the flag', checkCodes });
  return { first, reason: (await first.run()).reason };
}

const ANSWERED: Array<[string, Plan['checkCodes']]> = [
  ['QA tests pass', [0]],
  ['QA test timeout', ['timeout']],
];

for (const [reason, checkCodes] of ANSWERED) {
  test(`a user who answers a ${reason} hand-over sees the QA agent get the answer when the run resumes after a usage limit`, async (t) => {
    const handed = await handedOverAfterQa(t, checkCodes);
    expect(handed.reason).toBe(reason);
    const target = await retried(t, handed.first, {
      qaText: QA_COMMIT,
      agentFailures: [usageLimit('qa')],
    });
    redUntilImplemented(target);
    await expect(target.run()).rejects.toThrow(/rate_limit/);

    const report = await target.run();

    expect([report.outcome, report.reason]).toStrictEqual(['done', undefined]);
    expect(roles(target)).toStrictEqual(['qa', 'qa', 'implementer', 'reviewer']);
    expect(target.prompts[1]!.prompt).toContain(ANSWER_HEADING);
    expect(target.prompts[1]!.prompt).toContain(ANSWER);
  });
}

test('a user who answers a hand-over about a deleted file sees the fixer get the answer when the run resumes after a usage limit', async (t) => {
  const conflict = async () => ({
    target: 'origin/main',
    files: ['config.txt'],
    unmarked: ['config.txt'],
  });
  const first = await harness(t);
  first.context.ports.startMerge = conflict;
  expect((await first.run()).reason).toBe('merge conflict');
  const target = await retried(t, first, { agentFailures: [undefined, usageLimit('fixer')] });
  const { startMerge } = target.context.ports;
  target.context.ports.startMerge = async (...args) =>
    roles(target).filter((role) => role === 'fixer').length < 2 ? conflict() : startMerge(...args);
  await expect(target.run()).rejects.toThrow(/rate_limit/);

  const report = await target.run();

  expect([report.outcome, report.reason]).toStrictEqual(['done', undefined]);
  const fixers = target.prompts.filter(({ role }) => role === 'fixer');
  expect(fixers).toHaveLength(2);
  expect(fixers[1]!.prompt).toContain(ANSWER_HEADING);
  expect(fixers[1]!.prompt).toContain(ANSWER);
});

test('a user whose answered retry is stopped after the QA agent committed its tests sees the resumed run land the change with no second QA call', async (t) => {
  const { first } = await handedOverAfterQa(t);
  const stopped = await retried(t, first, { qaText: QA_COMMIT });
  stopped.context.ports.runCheck = async () => {
    stopped.stopNow();
    return { code: 143, output: '', timedOut: false };
  };
  await stopped.run();
  expect(roles(stopped)).toStrictEqual(['qa']);

  const resumed = await retried(t, stopped, {
    issue: { ...ISSUE, labels: ['status:in-progress'] },
    thread: [
      { author: 'maintainer', body: first.comments.at(-1)! },
      { author: 'maintainer', body: ANSWER },
    ],
  });
  redUntilImplemented(resumed);
  const report = await resumed.run();

  expect([report.outcome, report.reason]).toStrictEqual(['done', undefined]);
  expect(roles(resumed)).toStrictEqual(['implementer', 'reviewer']);
});

test('a user whose answered retry is stopped after the QA agent changed nothing sees the resumed run land the change with no second QA call', async (t) => {
  const { first } = await handedOverAfterQa(t);
  const stopped = await retried(t, first, { qaText: QA_COMMIT, commits: [false] });
  stopped.context.ports.runCheck = async () => {
    stopped.stopNow();
    return { code: 143, output: '', timedOut: false };
  };
  await stopped.run();
  expect(roles(stopped)).toStrictEqual(['qa']);

  const resumed = await retried(t, stopped, {
    issue: { ...ISSUE, labels: ['status:in-progress'] },
    thread: [
      { author: 'maintainer', body: first.comments.at(-1)! },
      { author: 'maintainer', body: ANSWER },
    ],
  });
  redUntilImplemented(resumed);
  const report = await resumed.run();

  expect([report.outcome, report.reason]).toStrictEqual(['done', undefined]);
  expect(roles(resumed)).toStrictEqual(['implementer', 'reviewer']);
});

test('a user who takes the needs-human label off a new hand-over without a comment sees the earlier answer not reused by the QA agent', async (t) => {
  const { first } = await handedOverAfterQa(t);
  const failed = await retried(t, first, { agentFailures: [new Error('the QA agent broke')] });
  expect((await failed.run()).outcome).toBe('error');

  const resumed = await retried(t, failed, {}, null);
  redUntilImplemented(resumed);
  const report = await resumed.run();

  expect([report.outcome, report.reason]).toStrictEqual(['done', undefined]);
  expect(roles(resumed)).toStrictEqual(['implementer', 'reviewer']);
});
