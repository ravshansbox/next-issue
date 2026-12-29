import { expect, test, type TestContext } from 'vitest';
import type { IssueState } from '../src/shared/state.mts';
import { APPROVE, changes, commentFails, harness, ISSUE, roles, SAVED } from './harness.mts';

const IN_REVIEW = { ...ISSUE, labels: ['status:in-review'] };
const BEFORE = { ...SAVED, ciFixes: 1, commitFixes: 1 };
const OLD_THREAD = [
  {
    author: 'bot',
    body: '### next-issue · Hand-over: needs help\n\nThe limit of 1 check fixes was reached.',
    url: 'https://github.com/o/r/issues/7#issuecomment-1',
    createdAt: '2026-01-02T00:00:00Z',
  },
  { author: 'owner', body: 'Use the fixture in test/data.', createdAt: '2026-01-03T00:00:00Z' },
];

type Target = Awaited<ReturnType<typeof harness>>;

function labelFails(target: Target) {
  const setLabel = target.context.ports.setLabel;
  target.context.ports.setLabel = async (repo, number, label, remove) => {
    if (label === 'status:needs-human') {
      throw new Error('gh: API rate limit exceeded');
    }
    return setLabel(repo, number, label, remove);
  };
}

test('the worker leaves an implementer commit untouched on retry when the hand-over label failed and no writer has answered', async (t) => {
  const first = await harness(t, {
    commits: [false],
    selfCommit: 'implementer',
    thread: OLD_THREAD,
  });
  labelFails(first);
  expect((await first.run()).outcome).toBe('error');
  const retry = {
    issue: { ...ISSUE, labels: ['status:in-progress'] },
    saved: (await first.state())!,
    head: Number(first.head()),
    earlier: 'fix: agent commit',
    commits: [false],
    writers: ['owner', 'bot'],
  };
  const next = await harness(t, { ...retry, thread: OLD_THREAD });
  expect((await next.run()).outcome).toBe('skipped');
  expect(roles(next)).toStrictEqual([]);
  expect(next.pushed).toStrictEqual([]);
  expect(next.landed).toStrictEqual([]);
  expect(next.head()).toBe(first.head());

  const answer = {
    author: 'owner',
    body: 'I inspected the commit; continue.',
    createdAt: '2026-01-04T00:00:00Z',
  };
  const answered = await harness(t, { ...retry, thread: [...OLD_THREAD, answer] });
  expect((await answered.run()).outcome).toBe('done');
  expect(answered.prompts[0]!.prompt).toMatch(
    /Answer of a person to the hand-over\n\n[^]*I inspected the commit/,
  );
});

test('the worker names the implementer and changed HEAD in a new hand-over instead of posting the pending reason', async (t) => {
  const first = await harness(t, { commits: [false] });
  labelFails(first);
  expect((await first.run()).outcome).toBe('error');
  const next = await harness(t, {
    saved: (await first.state())!,
    commits: [false],
    selfCommit: 'implementer',
  });
  expect((await next.run()).outcome).toBe('needs-human');
  expect(next.comments.at(-1)!).toMatch(/The implementer changed HEAD/);
});

function firstCommentFails(target: Target) {
  const commentOnIssue = target.context.ports.commentOnIssue;
  let failed = false;
  target.context.ports.commentOnIssue = async (repo, issue, body) => {
    if (!failed && body.includes('needs help')) {
      failed = true;
      throw new Error('gh: HTTP 502');
    }
    return commentOnIssue(repo, issue, body);
  };
}

const LIMIT_REASON = /The limit of 1 review rounds?[^\n]*before approval/;

async function assertResumedWithBudgets(t: TestContext, saved: unknown) {
  const kept = saved as typeof BEFORE;
  expect(kept.handedOver).toBe(undefined);
  expect(kept.ciFixes).toBe(BEFORE.ciFixes);
  expect(kept.commitFixes).toBe(BEFORE.commitFixes);
  expect(kept.reviewRounds).toBe(BEFORE.reviewRounds);
  expect(kept.reviewLog).toStrictEqual(BEFORE.reviewLog);
  const next = await harness(t, {
    issue: IN_REVIEW,
    saved: kept,
    thread: OLD_THREAD,
    writers: ['owner', 'bot'],
    config: { maxPreApprovalReviewRounds: 2, maxPostApprovalReviewRounds: 2 },
  });
  await next.run();
  const reviewer = next.prompts.find((entry) => entry.role === 'reviewer')!.prompt;
  expect(reviewer).not.toMatch(/Answer of a person to the hand-over/);
  expect(reviewer).toMatch(/- old/);
  expect(next.prompts.filter((entry) => entry.role === 'reviewer').length).toBe(1);
}

test('a user whose hand-over fails to set the needs-human label gets the next run to resume the issue with its budgets, findings and no hand-over reply', async (t) => {
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: BEFORE,
    config: { maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 1 },
  });
  labelFails(target);
  const report = await target.run();
  expect(report.outcome).toBe('error');
  await assertResumedWithBudgets(t, await target.state());
});

test('a user who stops a run now during a hand-over gets the issue stopped, and the next run resumes it with its budgets, findings and no hand-over reply', async (t) => {
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: BEFORE,
    config: { maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 1 },
    stopNowOnLabel: 'status:needs-human',
  });
  const report = await target.run();
  expect(report.outcome).toBe('stopped');
  await assertResumedWithBudgets(t, await target.state());
});

test('a user whose hand-over comment fails sees the original reason in the hand-over comment that posts after it', async (t) => {
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: BEFORE,
    config: { maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 1 },
  });
  firstCommentFails(target);
  await target.run();
  const handOvers = target.comments.filter((comment) => comment.includes('needs help'));
  expect(handOvers.length).toBe(1);
  expect(handOvers[0]!).toMatch(LIMIT_REASON);
  expect((await target.state())?.handedOver).toBe(true);
});

test('a user whose hand-over posts its label and comment gets the next run to reset the budgets and pass on the reply of a person', async (t) => {
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: BEFORE,
    config: { maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 1 },
  });
  expect((await target.run()).outcome).toBe('needs-human');
  const saved = (await target.state())!;
  expect(saved.handedOver).toBe(true);
  const next = await harness(t, {
    issue: { ...ISSUE, labels: [] },
    saved,
    thread: OLD_THREAD,
    writers: ['owner', 'bot'],
    config: { maxPreApprovalReviewRounds: 2, maxPostApprovalReviewRounds: 2 },
    verdicts: [changes('The count is wrong.'), APPROVE],
  });
  await next.run();
  const reviewer = next.prompts.find((entry) => entry.role === 'reviewer')!.prompt;
  expect(reviewer).not.toMatch(/- old/);
  const answered = next.prompts.filter(
    (entry) =>
      entry.role === 'fixer' &&
      /## Answer of a person to the hand-over\n\n[^]*Use the fixture in test\/data\./.test(
        entry.prompt,
      ),
  );
  expect(answered.length).not.toBe(0);
  const resumed = await next.state();
  expect(resumed?.ciFixes ?? 0).toBe(0);
});

async function labelledWithoutComment(t: TestContext) {
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: BEFORE,
    thread: OLD_THREAD,
    writers: ['owner', 'bot'],
    config: { maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 1 },
  });
  commentFails(target, 'gh: HTTP 502');
  expect((await target.run()).outcome).toBe('error');
  expect(target.labels.some((entry) => entry.label === 'status:needs-human')).toBeTruthy();
  return target;
}

const WAITING = { ...ISSUE, labels: ['status:needs-human'] };

test('a writer whose answer belongs to an earlier hand-over sees the next pass skip the issue with stop-label when the new hand-over comment failed', async (t) => {
  const first = await labelledWithoutComment(t);
  const next = await harness(t, {
    issue: WAITING,
    saved: (await first.state())!,
    thread: OLD_THREAD,
    writers: ['owner', 'bot'],
  });
  const report = await next.run();
  expect(report.outcome).toBe('skipped');
  expect(
    next.events.some((record) => record.kind === 'issue.skip' && record.reason === 'stop-label'),
  ).toBeTruthy();
  expect(roles(next)).toStrictEqual([]);
});

test('a writer who answers after a hand-over whose comment failed gets the next pass to claim the issue, reset the budgets and pass that answer to the fixer', async (t) => {
  const first = await labelledWithoutComment(t);
  const next = await harness(t, {
    issue: WAITING,
    saved: (await first.state())!,
    thread: [
      ...OLD_THREAD,
      { author: 'owner', body: 'Try the other fixture.', createdAt: '2026-01-04T00:00:00Z' },
    ],
    writers: ['owner', 'bot'],
    config: { maxPreApprovalReviewRounds: 2, maxPostApprovalReviewRounds: 2 },
    verdicts: [changes('The count is wrong.'), APPROVE],
  });
  await next.run();
  const reviewer = next.prompts.find((entry) => entry.role === 'reviewer')!.prompt;
  expect(reviewer).not.toMatch(/- old/);
  const fixer = next.prompts.find((entry) => entry.role === 'fixer')!.prompt;
  expect(fixer).toMatch(/## Answer of a person to the hand-over\n\n[^]*Try the other fixture\./);
  const answer = fixer.split('## Answer of a person to the hand-over')[1]!;
  expect(answer).not.toMatch(/Use the fixture in test\/data\./);
  expect((await next.state())?.ciFixes ?? 0).toBe(0);
});

test('a user whose hand-over cannot read the issue thread still gets the needs-human label and comment', async (t) => {
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: BEFORE,
    config: { maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 1 },
  });
  const { threadComments } = target.context.ports;
  let reads = 0;
  target.context.ports.threadComments = async (...args) => {
    reads += 1;
    if (reads > 1) {
      throw new Error('gh: HTTP 502');
    }
    return threadComments(...args);
  };
  expect((await target.run()).outcome).toBe('needs-human');
  expect(target.labels.some((entry) => entry.label === 'status:needs-human')).toBeTruthy();
  expect((await target.state())?.handedOver).toBe(true);
});

const RETRIED = { ...ISSUE, labels: [] };

test('a person who takes the label off a hand-over whose comment failed gets the next run to reset the budgets and run the reviewer instead of handing over', async (t) => {
  const first = await labelledWithoutComment(t);
  const next = await harness(t, {
    issue: RETRIED,
    saved: (await first.state())!,
    thread: OLD_THREAD,
    writers: ['owner', 'bot'],
    config: { maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 1 },
  });
  const report = await next.run();
  expect(report.outcome).not.toBe('needs-human');
  const reviewer = next.prompts.find((entry) => entry.role === 'reviewer')?.prompt;
  expect(reviewer !== undefined).toBeTruthy();
  expect(reviewer).not.toMatch(/- old/);
  expect((await next.state())?.ciFixes ?? 0).toBe(0);
});

test('a writer who answers a hand-over whose comment failed and then takes the label off gets that answer passed to the agents as the hand-over answer', async (t) => {
  const first = await labelledWithoutComment(t);
  const next = await harness(t, {
    issue: RETRIED,
    saved: (await first.state())!,
    thread: [
      ...OLD_THREAD,
      { author: 'owner', body: 'Try the other fixture.', createdAt: '2026-01-04T00:00:00Z' },
    ],
    writers: ['owner', 'bot'],
    config: { maxPreApprovalReviewRounds: 2, maxPostApprovalReviewRounds: 2 },
    verdicts: [changes('The count is wrong.'), APPROVE],
  });
  await next.run();
  const fixer = next.prompts.find((entry) => entry.role === 'fixer')!.prompt;
  expect(fixer).toMatch(/## Answer of a person to the hand-over\n\n[^]*Try the other fixture\./);
  const answer = fixer.split('## Answer of a person to the hand-over')[1]!;
  expect(answer).not.toMatch(/Use the fixture in test\/data\./);
});

async function labelledThenRetryFails(t: TestContext, threadFails: boolean) {
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: BEFORE,
    thread: OLD_THREAD,
    writers: ['owner', 'bot'],
    config: { maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 1 },
  });
  const { ports } = target.context;
  const { commentOnIssue, setLabel, threadComments } = ports;
  let outage = false;
  ports.commentOnIssue = async (repo, issue, body) => {
    if (body.includes('needs help')) {
      outage = true;
      throw new Error('gh: HTTP 502');
    }
    return commentOnIssue(repo, issue, body);
  };
  ports.setLabel = async (repo, number, label, remove) => {
    if (outage && label === 'status:needs-human') {
      throw new Error('gh: HTTP 502');
    }
    return setLabel(repo, number, label, remove);
  };
  ports.threadComments = async (...args) => {
    if (outage && threadFails) {
      throw new Error('gh: HTTP 502');
    }
    return threadComments(...args);
  };
  expect((await target.run()).outcome).toBe('error');
  expect(target.labels.some((entry) => entry.label === 'status:needs-human')).toBeTruthy();
  return target;
}

test('a person who takes the label off a hand-over whose comment and retried label edit failed gets the next run to reset the budgets and run the reviewer instead of handing over', async (t) => {
  const first = await labelledThenRetryFails(t, false);
  const next = await harness(t, {
    issue: RETRIED,
    saved: (await first.state())!,
    thread: OLD_THREAD,
    writers: ['owner', 'bot'],
    config: { maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 1 },
  });
  const report = await next.run();
  expect(report.reason).not.toBe('review budget');
  expect(report.outcome).not.toBe('needs-human');
  const reviewer = next.prompts.find((entry) => entry.role === 'reviewer')?.prompt;
  expect(reviewer !== undefined).toBeTruthy();
  expect(reviewer).not.toMatch(/- old/);
  expect((await next.state())?.ciFixes ?? 0).toBe(0);
});

test('a writer who answers a hand-over whose comment, retried label edit and retried thread read failed gets the next pass to claim the issue and pass that answer to the fixer', async (t) => {
  const first = await labelledThenRetryFails(t, true);
  const next = await harness(t, {
    issue: WAITING,
    saved: (await first.state())!,
    thread: [
      ...OLD_THREAD,
      { author: 'owner', body: 'Try the other fixture.', createdAt: '2026-01-04T00:00:00Z' },
    ],
    writers: ['owner', 'bot'],
    config: { maxPreApprovalReviewRounds: 2, maxPostApprovalReviewRounds: 2 },
    verdicts: [changes('The count is wrong.'), APPROVE],
  });
  await next.run();
  const reviewer = next.prompts.find((entry) => entry.role === 'reviewer')!.prompt;
  expect(reviewer).not.toMatch(/- old/);
  const fixer = next.prompts.find((entry) => entry.role === 'fixer')!.prompt;
  expect(fixer).toMatch(/## Answer of a person to the hand-over\n\n[^]*Try the other fixture\./);
  const answer = fixer.split('## Answer of a person to the hand-over')[1]!;
  expect(answer).not.toMatch(/Use the fixture in test\/data\./);
  expect((await next.state())?.ciFixes ?? 0).toBe(0);
});

test('a user whose failed hand-over is resumed and fails later with a new reason sees the first reason and the new failure in the hand-over comment and the first reason in the saved state before the comment', async (t) => {
  const first = await labelledWithoutComment(t);
  const saved = (await first.state())!;
  expect(saved.pendingHandOver?.reason).toMatch(LIMIT_REASON);
  const next = await harness(t, {
    issue: { ...ISSUE, labels: [] },
    saved,
    config: { maxPreApprovalReviewRounds: 2, maxPostApprovalReviewRounds: 2, maxCiFixes: 0 },
    baseChecks: ['fail'],
    verdicts: [APPROVE],
  });
  let atLabel: unknown;
  let atComment: unknown;
  const { commentOnIssue, setLabel } = next.context.ports;
  next.context.ports.setLabel = async (repo, number, label, remove) => {
    if (label === 'status:needs-human') {
      atLabel = await next.state();
    }
    return setLabel(repo, number, label, remove);
  };
  next.context.ports.commentOnIssue = async (repo, issue, body) => {
    if (body.includes('needs help')) {
      atComment = await next.state();
    }
    return commentOnIssue(repo, issue, body);
  };
  expect((await next.run()).outcome).toBe('needs-human');
  expect(
    (atLabel as { pendingHandOver?: { reason?: string } } | undefined)?.pendingHandOver?.reason,
  ).toMatch(LIMIT_REASON);
  expect(
    (atComment as { pendingHandOver?: { reason?: string } } | undefined)?.pendingHandOver?.reason,
  ).toMatch(LIMIT_REASON);
  const handOvers = next.comments.filter((comment) => comment.includes('needs help'));
  expect(handOvers.length).toBe(1);
  expect(handOvers[0]!).toMatch(LIMIT_REASON);
  expect(handOvers[0]!).toMatch(
    /The checks on main failed and the limit of 0 check fixes was reached\./,
  );
});

test('a user whose failed hand-over is resumed and fails later with the same reason sees the reason once in the hand-over comment', async (t) => {
  const first = await harness(t, {
    issue: IN_REVIEW,
    saved: BEFORE,
    config: { maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 1 },
    stopNowOnLabel: 'status:needs-human',
  });
  expect((await first.run()).outcome).toBe('stopped');
  const reason = (await first.state())!.pendingHandOver!.reason!;
  expect(reason).toMatch(LIMIT_REASON);
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: { ...BEFORE, pendingHandOver: { reason } },
    config: { maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 1 },
  });
  expect((await target.run()).outcome).toBe('needs-human');
  const handOvers = target.comments.filter((comment) => comment.includes('needs help'));
  expect(handOvers).toStrictEqual([`### next-issue · Hand-over: needs help\n\n${reason}`]);
});

test('a user whose stale network-error hand-over is resumed and whose landed checks cannot be read sees the old reason and the current failure with its unverified-base note', async (t) => {
  const stale = 'The run failed: error connecting to api.github.com';
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: { ...SAVED, landed: ['2'], pendingHandOver: { reason: stale } },
  });
  target.context.ports.waitForCiChecks = async () => {
    throw new Error('gh: HTTP 502');
  };
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.halt).toBe(undefined);
  const handOvers = target.comments.filter((comment) => comment.includes('needs help'));
  expect(handOvers.length).toBe(1);
  expect(handOvers[0]!).toContain(stale);
  expect(handOvers[0]!).toMatch(
    /The read of the checks on main failed: gh: HTTP 502\. The landed commit is on `main`, and its checks were not awaited\..*no run lands another change/s,
  );
});

test('a user who stops a run after saving a pending hand-over and resumes it sees the first reason kept before the later hand-over label step', async (t) => {
  const first = await harness(t, {
    issue: IN_REVIEW,
    saved: BEFORE,
    config: { maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 1 },
    stopNowOnLabel: 'status:needs-human',
  });
  expect((await first.run()).outcome).toBe('stopped');
  const saved = (await first.state())!;
  expect(saved.pendingHandOver?.reason).toMatch(LIMIT_REASON);
  const next = await harness(t, {
    issue: IN_REVIEW,
    saved,
    config: { maxPreApprovalReviewRounds: 2, maxPostApprovalReviewRounds: 2, maxCiFixes: 0 },
    baseChecks: ['fail'],
    verdicts: [APPROVE],
    stopNowOnLabel: 'status:needs-human',
  });
  expect((await next.run()).outcome).toBe('stopped');
  expect((await next.state())?.pendingHandOver?.reason).toMatch(LIMIT_REASON);
});

function threadFailsAfterFirstRead(target: Target) {
  const { threadComments } = target.context.ports;
  let reads = 0;
  target.context.ports.threadComments = async (...args) => {
    reads += 1;
    if (reads > 1) {
      throw new Error('gh: HTTP 502');
    }
    return threadComments(...args);
  };
}

function needsHumanLabelFails(target: Target) {
  const { setLabel } = target.context.ports;
  target.context.ports.setLabel = async (repo, number, label, remove) => {
    if (label === 'status:needs-human') {
      throw new Error('gh: HTTP 502');
    }
    return setLabel(repo, number, label, remove);
  };
}

test('a writer who answers a hand-over whose thread read and label edit failed gets the next run to claim the issue and pass that answer to the fixer', async (t) => {
  const first = await harness(t, {
    issue: IN_REVIEW,
    saved: BEFORE,
    thread: OLD_THREAD,
    writers: ['owner', 'bot'],
    config: { maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 1 },
  });
  threadFailsAfterFirstRead(first);
  needsHumanLabelFails(first);
  expect((await first.run()).outcome).toBe('error');
  const saved = (await first.state())!;
  expect(saved.pendingHandOver !== undefined).toBeTruthy();
  expect(saved.pendingHandOver!.since).toBe(undefined);
  expect(first.labels.some((entry) => entry.label === 'status:todo')).toBeTruthy();
  expect(!first.labels.some((entry) => entry.label === 'status:needs-human')).toBeTruthy();
  const next = await harness(t, {
    issue: { ...ISSUE, labels: ['status:todo'] },
    saved,
    thread: [
      ...OLD_THREAD,
      { author: 'owner', body: 'Try the other fixture.', createdAt: '2026-01-04T00:00:00Z' },
    ],
    writers: ['owner', 'bot'],
    config: { maxPreApprovalReviewRounds: 2, maxPostApprovalReviewRounds: 2 },
    verdicts: [changes('The count is wrong.'), APPROVE],
  });
  await next.run();
  const fixer = next.prompts.find((entry) => entry.role === 'fixer')?.prompt;
  expect(fixer !== undefined).toBeTruthy();
  expect(fixer).toMatch(/## Answer of a person to the hand-over\n\n[^]*Try the other fixture\./);
  expect((await next.state())?.ciFixes ?? 0).toBe(0);
});

test('a writer who answers a hand-over whose thread read and comment failed while the issue keeps the needs-human label gets the next pass to claim the issue and pass that answer to the fixer', async (t) => {
  const first = await harness(t, {
    issue: IN_REVIEW,
    saved: BEFORE,
    thread: OLD_THREAD,
    writers: ['owner', 'bot'],
    config: { maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 1 },
  });
  threadFailsAfterFirstRead(first);
  commentFails(first, 'gh: HTTP 502');
  expect((await first.run()).outcome).toBe('error');
  const saved = (await first.state())!;
  expect(saved.pendingHandOver !== undefined).toBeTruthy();
  expect(saved.pendingHandOver!.since).toBe(undefined);
  expect(first.labels.some((entry) => entry.label === 'status:needs-human')).toBeTruthy();
  const next = await harness(t, {
    issue: WAITING,
    saved,
    thread: [
      ...OLD_THREAD,
      { author: 'owner', body: 'Try the other fixture.', createdAt: '2026-01-04T00:00:00Z' },
    ],
    writers: ['owner', 'bot'],
    config: { maxPreApprovalReviewRounds: 2, maxPostApprovalReviewRounds: 2 },
    verdicts: [changes('The count is wrong.'), APPROVE],
  });
  await next.run();
  const fixer = next.prompts.find((entry) => entry.role === 'fixer')?.prompt;
  expect(fixer !== undefined).toBeTruthy();
  expect(fixer).toMatch(/## Answer of a person to the hand-over\n\n[^]*Try the other fixture\./);
  expect((await next.state())?.ciFixes ?? 0).toBe(0);
});

function stopAfterClaimBeforeReply(target: Target) {
  const { ports } = target.context;
  const { setIssueStatus, threadComments } = ports;
  let claimed = false;
  ports.setIssueStatus = async (repo, number, status) => {
    await setIssueStatus(repo, number, status);
    claimed = true;
  };
  ports.threadComments = async (repo, number) => {
    if (claimed) {
      target.stopNow();
      throw new Error('The run stopped.');
    }
    return threadComments(repo, number);
  };
}

async function assertAnswerAfterClaimStop(
  t: TestContext,
  saved: IssueState,
  thread: Array<{ author: string; body: string; createdAt?: string }>,
) {
  const first = await harness(t, {
    issue: { ...ISSUE, labels: [] },
    saved,
    thread,
    writers: ['owner', 'bot'],
  });
  stopAfterClaimBeforeReply(first);
  expect((await first.run()).outcome).toBe('stopped');
  const next = await harness(t, {
    issue: { ...ISSUE, labels: [] },
    saved: (await first.state())!,
    thread,
    writers: ['owner', 'bot'],
    config: { maxPreApprovalReviewRounds: 2, maxPostApprovalReviewRounds: 2 },
    verdicts: [changes('The count is wrong.'), APPROVE],
  });
  await next.run();
  const implementer = next.prompts.find((entry) => entry.role === 'implementer')!.prompt;
  const fixer = next.prompts.find((entry) => entry.role === 'fixer')!.prompt;
  for (const prompt of [implementer, fixer]) {
    expect(prompt).toMatch(
      /## Answer of a person to the hand-over\n\n[^]*Use the fixture in test\/data\./,
    );
  }
}

test('a person whose handed-over claim stops after the claim status update sees the next run pass their answer to the implementer and fixer', async (t) => {
  await assertAnswerAfterClaimStop(
    t,
    { ...BEFORE, phase: 'claimed', handedOver: true },
    OLD_THREAD,
  );
});

test('a writer whose answered failed hand-over stops after the claim status update sees the next run pass their answer to the implementer and fixer', async (t) => {
  await assertAnswerAfterClaimStop(
    t,
    {
      ...BEFORE,
      phase: 'claimed',
      pendingHandOver: {
        reason: 'The limit of 1 check fixes was reached.',
        since: '2026-01-02T00:00:00Z',
        labelled: true,
      },
    },
    OLD_THREAD,
  );
});
