import assert from 'node:assert/strict';
import { test } from 'node:test';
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
  assert.equal((await first.run()).outcome, 'error');
  const retry = {
    issue: { ...ISSUE, labels: ['status:in-progress'] },
    saved: (await first.state())!,
    head: Number(first.head()),
    earlier: 'fix: agent commit',
    commits: [false],
    writers: ['owner', 'bot'],
  };
  const next = await harness(t, { ...retry, thread: OLD_THREAD });
  assert.equal((await next.run()).outcome, 'skipped');
  assert.deepEqual(roles(next), []);
  assert.deepEqual(next.pushed, []);
  assert.deepEqual(next.landed, []);
  assert.equal(next.head(), first.head());

  const answer = {
    author: 'owner',
    body: 'I inspected the commit; continue.',
    createdAt: '2026-01-04T00:00:00Z',
  };
  const answered = await harness(t, { ...retry, thread: [...OLD_THREAD, answer] });
  assert.equal((await answered.run()).outcome, 'done');
  assert.match(
    answered.prompts[0]!.prompt,
    /Answer of a person to the hand-over\n\n[^]*I inspected the commit/,
  );
});

test('the worker names the implementer and changed HEAD in a new hand-over instead of posting the pending reason', async (t) => {
  const first = await harness(t, { commits: [false] });
  labelFails(first);
  assert.equal((await first.run()).outcome, 'error');
  const next = await harness(t, {
    saved: (await first.state())!,
    commits: [false],
    selfCommit: 'implementer',
  });
  assert.equal((await next.run()).outcome, 'needs-human');
  assert.match(next.comments.at(-1)!, /The implementer changed HEAD/);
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

async function assertResumedWithBudgets(t: test.TestContext, saved: unknown) {
  const kept = saved as typeof BEFORE;
  assert.equal(kept.handedOver, undefined);
  assert.equal(kept.ciFixes, BEFORE.ciFixes);
  assert.equal(kept.commitFixes, BEFORE.commitFixes);
  assert.equal(kept.reviewRounds, BEFORE.reviewRounds);
  assert.deepEqual(kept.reviewLog, BEFORE.reviewLog);
  const next = await harness(t, {
    issue: IN_REVIEW,
    saved: kept,
    thread: OLD_THREAD,
    writers: ['owner', 'bot'],
    config: { maxReviewRounds: 2 },
  });
  await next.run();
  const reviewer = next.prompts.find((entry) => entry.role === 'reviewer')!.prompt;
  assert.doesNotMatch(reviewer, /Answer of a person to the hand-over/);
  assert.match(reviewer, /- old/);
  assert.equal(next.prompts.filter((entry) => entry.role === 'reviewer').length, 1);
}

test('a user whose hand-over fails to set the needs-human label gets the next run to resume the issue with its budgets, findings and no hand-over reply', async (t) => {
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: BEFORE,
    config: { maxReviewRounds: 1 },
  });
  labelFails(target);
  const report = await target.run();
  assert.equal(report.outcome, 'error');
  await assertResumedWithBudgets(t, await target.state());
});

test('a user who stops a run now during a hand-over gets the issue stopped, and the next run resumes it with its budgets, findings and no hand-over reply', async (t) => {
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: BEFORE,
    config: { maxReviewRounds: 1 },
    stopNowOnLabel: 'status:needs-human',
  });
  const report = await target.run();
  assert.equal(report.outcome, 'stopped');
  await assertResumedWithBudgets(t, await target.state());
});

test('a user whose hand-over comment fails sees the original reason in the hand-over comment that posts after it', async (t) => {
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: BEFORE,
    config: { maxReviewRounds: 1 },
  });
  firstCommentFails(target);
  await target.run();
  const handOvers = target.comments.filter((comment) => comment.includes('needs help'));
  assert.equal(handOvers.length, 1);
  assert.match(handOvers[0]!, /The limit of 1 review rounds was reached\./);
  assert.equal((await target.state())?.handedOver, true);
});

test('a user whose hand-over posts its label and comment gets the next run to reset the budgets and pass on the reply of a person', async (t) => {
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: BEFORE,
    config: { maxReviewRounds: 1 },
  });
  assert.equal((await target.run()).outcome, 'needs-human');
  const saved = (await target.state())!;
  assert.equal(saved.handedOver, true);
  const next = await harness(t, {
    issue: { ...ISSUE, labels: [] },
    saved,
    thread: OLD_THREAD,
    writers: ['owner', 'bot'],
    config: { maxReviewRounds: 2 },
    verdicts: [changes('The count is wrong.'), APPROVE],
  });
  await next.run();
  const reviewer = next.prompts.find((entry) => entry.role === 'reviewer')!.prompt;
  assert.doesNotMatch(reviewer, /- old/);
  const answered = next.prompts.filter(
    (entry) =>
      entry.role === 'fixer' &&
      /## Answer of a person to the hand-over\n\n[^]*Use the fixture in test\/data\./.test(
        entry.prompt,
      ),
  );
  assert.notEqual(answered.length, 0);
  const resumed = await next.state();
  assert.equal(resumed?.ciFixes ?? 0, 0);
});

async function labelledWithoutComment(t: test.TestContext) {
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: BEFORE,
    thread: OLD_THREAD,
    writers: ['owner', 'bot'],
    config: { maxReviewRounds: 1 },
  });
  commentFails(target, 'gh: HTTP 502');
  assert.equal((await target.run()).outcome, 'error');
  assert.ok(target.labels.some((entry) => entry.label === 'status:needs-human'));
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
  assert.equal(report.outcome, 'skipped');
  assert.ok(
    next.events.some((record) => record.kind === 'issue.skip' && record.reason === 'stop-label'),
  );
  assert.deepEqual(roles(next), []);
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
    config: { maxReviewRounds: 2 },
    verdicts: [changes('The count is wrong.'), APPROVE],
  });
  await next.run();
  const reviewer = next.prompts.find((entry) => entry.role === 'reviewer')!.prompt;
  assert.doesNotMatch(reviewer, /- old/);
  const fixer = next.prompts.find((entry) => entry.role === 'fixer')!.prompt;
  assert.match(fixer, /## Answer of a person to the hand-over\n\n[^]*Try the other fixture\./);
  const answer = fixer.split('## Answer of a person to the hand-over')[1]!;
  assert.doesNotMatch(answer, /Use the fixture in test\/data\./);
  assert.equal((await next.state())?.ciFixes ?? 0, 0);
});

test('a user whose hand-over cannot read the issue thread still gets the needs-human label and comment', async (t) => {
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: BEFORE,
    config: { maxReviewRounds: 1 },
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
  assert.equal((await target.run()).outcome, 'needs-human');
  assert.ok(target.labels.some((entry) => entry.label === 'status:needs-human'));
  assert.equal((await target.state())?.handedOver, true);
});

const RETRIED = { ...ISSUE, labels: [] };

test('a person who takes the label off a hand-over whose comment failed gets the next run to reset the budgets and run the reviewer instead of handing over', async (t) => {
  const first = await labelledWithoutComment(t);
  const next = await harness(t, {
    issue: RETRIED,
    saved: (await first.state())!,
    thread: OLD_THREAD,
    writers: ['owner', 'bot'],
    config: { maxReviewRounds: 1 },
  });
  const report = await next.run();
  assert.notEqual(report.outcome, 'needs-human');
  const reviewer = next.prompts.find((entry) => entry.role === 'reviewer')?.prompt;
  assert.ok(reviewer !== undefined);
  assert.doesNotMatch(reviewer, /- old/);
  assert.equal((await next.state())?.ciFixes ?? 0, 0);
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
    config: { maxReviewRounds: 2 },
    verdicts: [changes('The count is wrong.'), APPROVE],
  });
  await next.run();
  const fixer = next.prompts.find((entry) => entry.role === 'fixer')!.prompt;
  assert.match(fixer, /## Answer of a person to the hand-over\n\n[^]*Try the other fixture\./);
  const answer = fixer.split('## Answer of a person to the hand-over')[1]!;
  assert.doesNotMatch(answer, /Use the fixture in test\/data\./);
});

async function labelledThenRetryFails(t: test.TestContext, threadFails: boolean) {
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: BEFORE,
    thread: OLD_THREAD,
    writers: ['owner', 'bot'],
    config: { maxReviewRounds: 1 },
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
  assert.equal((await target.run()).outcome, 'error');
  assert.ok(target.labels.some((entry) => entry.label === 'status:needs-human'));
  return target;
}

test('a person who takes the label off a hand-over whose comment and retried label edit failed gets the next run to reset the budgets and run the reviewer instead of handing over', async (t) => {
  const first = await labelledThenRetryFails(t, false);
  const next = await harness(t, {
    issue: RETRIED,
    saved: (await first.state())!,
    thread: OLD_THREAD,
    writers: ['owner', 'bot'],
    config: { maxReviewRounds: 1 },
  });
  const report = await next.run();
  assert.notEqual(report.reason, 'review budget');
  assert.notEqual(report.outcome, 'needs-human');
  const reviewer = next.prompts.find((entry) => entry.role === 'reviewer')?.prompt;
  assert.ok(reviewer !== undefined);
  assert.doesNotMatch(reviewer, /- old/);
  assert.equal((await next.state())?.ciFixes ?? 0, 0);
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
    config: { maxReviewRounds: 2 },
    verdicts: [changes('The count is wrong.'), APPROVE],
  });
  await next.run();
  const reviewer = next.prompts.find((entry) => entry.role === 'reviewer')!.prompt;
  assert.doesNotMatch(reviewer, /- old/);
  const fixer = next.prompts.find((entry) => entry.role === 'fixer')!.prompt;
  assert.match(fixer, /## Answer of a person to the hand-over\n\n[^]*Try the other fixture\./);
  const answer = fixer.split('## Answer of a person to the hand-over')[1]!;
  assert.doesNotMatch(answer, /Use the fixture in test\/data\./);
  assert.equal((await next.state())?.ciFixes ?? 0, 0);
});

test('a user whose failed hand-over is resumed and fails later with a new reason sees the first reason in the hand-over comment and in the saved state before the comment', async (t) => {
  const first = await labelledWithoutComment(t);
  const saved = (await first.state())!;
  assert.equal(saved.pendingHandOver?.reason, 'The limit of 1 review rounds was reached.');
  const next = await harness(t, {
    issue: { ...ISSUE, labels: [] },
    saved,
    config: { maxReviewRounds: 2, maxCiFixes: 0 },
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
  assert.equal((await next.run()).outcome, 'needs-human');
  assert.equal(
    (atLabel as { pendingHandOver?: { reason?: string } } | undefined)?.pendingHandOver?.reason,
    'The limit of 1 review rounds was reached.',
  );
  assert.equal(
    (atComment as { pendingHandOver?: { reason?: string } } | undefined)?.pendingHandOver?.reason,
    'The limit of 1 review rounds was reached.',
  );
  const handOvers = next.comments.filter((comment) => comment.includes('needs help'));
  assert.equal(handOvers.length, 1);
  assert.match(handOvers[0]!, /The limit of 1 review rounds was reached\./);
  assert.doesNotMatch(handOvers[0]!, /check fixes/);
});

test('a user who stops a run after saving a pending hand-over and resumes it sees the first reason kept before the later hand-over label step', async (t) => {
  const first = await harness(t, {
    issue: IN_REVIEW,
    saved: BEFORE,
    config: { maxReviewRounds: 1 },
    stopNowOnLabel: 'status:needs-human',
  });
  assert.equal((await first.run()).outcome, 'stopped');
  const saved = (await first.state())!;
  assert.equal(saved.pendingHandOver?.reason, 'The limit of 1 review rounds was reached.');
  const next = await harness(t, {
    issue: IN_REVIEW,
    saved,
    config: { maxReviewRounds: 2, maxCiFixes: 0 },
    baseChecks: ['fail'],
    verdicts: [APPROVE],
    stopNowOnLabel: 'status:needs-human',
  });
  assert.equal((await next.run()).outcome, 'stopped');
  assert.equal(
    (await next.state())?.pendingHandOver?.reason,
    'The limit of 1 review rounds was reached.',
  );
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
    config: { maxReviewRounds: 1 },
  });
  threadFailsAfterFirstRead(first);
  needsHumanLabelFails(first);
  assert.equal((await first.run()).outcome, 'error');
  const saved = (await first.state())!;
  assert.ok(saved.pendingHandOver !== undefined);
  assert.equal(saved.pendingHandOver.since, undefined);
  assert.ok(first.labels.some((entry) => entry.label === 'status:todo'));
  assert.ok(!first.labels.some((entry) => entry.label === 'status:needs-human'));
  const next = await harness(t, {
    issue: { ...ISSUE, labels: ['status:todo'] },
    saved,
    thread: [
      ...OLD_THREAD,
      { author: 'owner', body: 'Try the other fixture.', createdAt: '2026-01-04T00:00:00Z' },
    ],
    writers: ['owner', 'bot'],
    config: { maxReviewRounds: 2 },
    verdicts: [changes('The count is wrong.'), APPROVE],
  });
  await next.run();
  const fixer = next.prompts.find((entry) => entry.role === 'fixer')?.prompt;
  assert.ok(fixer !== undefined);
  assert.match(fixer, /## Answer of a person to the hand-over\n\n[^]*Try the other fixture\./);
  assert.equal((await next.state())?.ciFixes ?? 0, 0);
});

test('a writer who answers a hand-over whose thread read and comment failed while the issue keeps the needs-human label gets the next pass to claim the issue and pass that answer to the fixer', async (t) => {
  const first = await harness(t, {
    issue: IN_REVIEW,
    saved: BEFORE,
    thread: OLD_THREAD,
    writers: ['owner', 'bot'],
    config: { maxReviewRounds: 1 },
  });
  threadFailsAfterFirstRead(first);
  commentFails(first, 'gh: HTTP 502');
  assert.equal((await first.run()).outcome, 'error');
  const saved = (await first.state())!;
  assert.ok(saved.pendingHandOver !== undefined);
  assert.equal(saved.pendingHandOver.since, undefined);
  assert.ok(first.labels.some((entry) => entry.label === 'status:needs-human'));
  const next = await harness(t, {
    issue: WAITING,
    saved,
    thread: [
      ...OLD_THREAD,
      { author: 'owner', body: 'Try the other fixture.', createdAt: '2026-01-04T00:00:00Z' },
    ],
    writers: ['owner', 'bot'],
    config: { maxReviewRounds: 2 },
    verdicts: [changes('The count is wrong.'), APPROVE],
  });
  await next.run();
  const fixer = next.prompts.find((entry) => entry.role === 'fixer')?.prompt;
  assert.ok(fixer !== undefined);
  assert.match(fixer, /## Answer of a person to the hand-over\n\n[^]*Try the other fixture\./);
  assert.equal((await next.state())?.ciFixes ?? 0, 0);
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
  t: test.TestContext,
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
  assert.equal((await first.run()).outcome, 'stopped');
  const next = await harness(t, {
    issue: { ...ISSUE, labels: [] },
    saved: (await first.state())!,
    thread,
    writers: ['owner', 'bot'],
    config: { maxReviewRounds: 2 },
    verdicts: [changes('The count is wrong.'), APPROVE],
  });
  await next.run();
  const implementer = next.prompts.find((entry) => entry.role === 'implementer')!.prompt;
  const fixer = next.prompts.find((entry) => entry.role === 'fixer')!.prompt;
  for (const prompt of [implementer, fixer]) {
    assert.match(
      prompt,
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
