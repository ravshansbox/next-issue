import { expect, test, vi, type TestContext } from 'vitest';
import { setTimeout as sleep } from 'node:timers/promises';
import { onStop, stopChildren, watch } from '../src/shared/children.mts';
import { pendingIssues } from '../src/worker/pending.mts';
import { processIssue } from '../src/worker/pipeline.mts';
import { type IssueState, writeState } from '../src/shared/state.mts';
import {
  APPROVE,
  changes,
  type Harness,
  harness,
  ISSUE,
  minor,
  type Plan,
  roles,
  SAVED,
} from './harness.mts';

async function olderIssueBlocked(t: TestContext, root: string): Promise<void> {
  const older = await harness(t, { root, issue: { ...ISSUE, number: 5 } });
  const blocked = await older.run();
  expect(blocked.outcome).toBe('stopped');
  expect(blocked.reason).toBe('base unchecked');
  expect(older.landed).toStrictEqual([]);
}

async function olderIssueLandsOnceChecksRead(t: TestContext, root: string): Promise<void> {
  await olderIssueBlocked(t, root);
  const resumed = await harness(t, {
    root,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    baseMoved: true,
  });
  expect((await resumed.run()).outcome).toBe('done');
  expect(resumed.baseWaits).toStrictEqual(['2']);
  const next = await harness(t, { root, issue: { ...ISSUE, number: 5 } });
  expect((await next.run()).outcome).toBe('done');
  expect(next.landed.length).toBe(1);
}

test('a user who asks to stop during the implementation gets the run stopped before the push, with the state kept', async (t) => {
  const target = await harness(t, { pressDuring: 'implementer' });
  const report = await target.run();
  expect(report.outcome).toBe('stopped');
  expect(roles(target)).toStrictEqual(['qa', 'implementer']);
  expect(target.landed).toStrictEqual([]);
  expect((await target.state())?.phase).toBe('implemented');
  expect(target.labels.at(-1)?.label).toBe('status:in-progress');
});

test('a user who asks to stop during the fix of main gets the fix landed first', async (t) => {
  const target = await harness(t, { pressDuring: 'fixer', baseChecks: ['fail', 'pass'] });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer', 'fixer']);
  expect(target.landed).toStrictEqual(['2', '4']);
});

test('a user who asks to stop during a review round gets the fix and no next review', async (t) => {
  const target = await harness(t, {
    pressDuring: 'reviewer',
    verdicts: [changes('Rename it.'), APPROVE],
  });
  const report = await target.run();
  expect(report.outcome).toBe('stopped');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer', 'fixer']);
  expect((await target.state())?.reviewRounds).toBe(1);
  expect(target.labels.at(-1)?.label).toBe('status:in-review');
});

test('a user who stops a run now while a push to main lands gets the next run to await the checks of that commit with no new review', async (t) => {
  const first = await harness(t, { pushLandsAndStops: true });
  expect((await first.run()).outcome).toBe('stopped');
  const saved = await first.state();
  const target = await harness(t, { saved, baseMoved: true });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual([]);
  expect(target.landed).toStrictEqual([]);
  expect(target.baseWaits).toStrictEqual(['2']);
  expect(target.closed).toStrictEqual([7]);
});

test('a user who stops a run now while it waits for the checks of a landed commit gets no other issue landed by the next run until those checks are read', async (t) => {
  const first = await harness(t, { verdicts: [APPROVE, APPROVE] });
  first.context.ports.waitForCiChecks = async () => {
    first.stopNow();
    throw new Error('The run stopped.');
  };
  expect((await first.run()).outcome).toBe('stopped');
  const root = first.context.repo.root;
  await olderIssueLandsOnceChecksRead(t, root);
});

test('a user who stops a run now while a push to main lands gets no other issue landed by the next run until the stopped issue reads the checks of that commit', async (t) => {
  const first = await harness(t, { pushLandsAndStops: true });
  expect((await first.run()).outcome).toBe('stopped');
  const root = first.context.repo.root;
  await olderIssueLandsOnceChecksRead(t, root);
});

for (const state of ['timeout', 'cancelled'] as const) {
  test(`a user who stops a run now while it hands over an issue whose landed checks ended in ${state} gets no other issue landed by the next run`, async (t) => {
    const first = await harness(t, { baseChecks: [state] });
    const threadComments = first.context.ports.threadComments;
    let killed: IssueState | undefined;
    first.context.ports.threadComments = async (...parameters) => {
      if (first.baseWaits.length === 0) {
        return threadComments(...parameters);
      }
      killed = await first.state();
      first.stopNow();
      throw new Error('gh issue view failed with code 143');
    };
    await first.run();
    await writeState(first.context.repo, killed!);
    await olderIssueBlocked(t, first.context.repo.root);
  });
}

test('a user who stops a run now while a push to main fails to land gets the stopped issue pushed again and an older approved issue landed after it', async (t) => {
  const first = await harness(t, { pushLandsAndStops: true });
  expect((await first.run()).outcome).toBe('stopped');
  const root = first.context.repo.root;
  const resumed = await harness(t, { root, issue: { ...ISSUE, labels: ['status:in-review'] } });
  expect((await resumed.run()).outcome).toBe('done');
  expect(resumed.landed.length).toBe(1);
  const older = await harness(t, { root, issue: { ...ISSUE, number: 5 } });
  expect((await older.run()).outcome).toBe('done');
  expect(older.landed.length).toBe(1);
});

test('a user who stops a run now while a push to main lands, and stops the resumed issue again while it waits for the checks of that commit, gets no other issue landed by the run after', async (t) => {
  const first = await harness(t, { pushLandsAndStops: true });
  expect((await first.run()).outcome).toBe('stopped');
  const root = first.context.repo.root;
  const resumed = await harness(t, {
    root,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    baseMoved: true,
  });
  resumed.context.ports.waitForCiChecks = async () => {
    resumed.stopNow();
    throw new Error('The run stopped.');
  };
  expect((await resumed.run()).outcome).toBe('stopped');
  await olderIssueBlocked(t, root);
});

test('a user who stops a run now while it reverts a landed commit whose checks failed gets no other issue landed by the next run until the stopped issue settles the base', async (t) => {
  const config = { maxCiFixes: 0 };
  const first = await harness(t, { verdicts: [APPROVE, APPROVE], config, baseChecks: ['fail'] });
  first.context.ports.revertOnBase = async () => {
    first.stopNow();
    throw new Error('The run stopped.');
  };
  expect((await first.run()).outcome).toBe('stopped');
  const root = first.context.repo.root;
  await olderIssueBlocked(t, root);
  const resumed = await harness(t, {
    root,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    config,
    baseMoved: true,
    baseChecks: ['fail'],
  });
  await resumed.run();
  expect((await resumed.state())?.halted).toBe(undefined);
  const next = await harness(t, { root, issue: { ...ISSUE, number: 5 } });
  expect((await next.run()).outcome).toBe('done');
  expect(next.landed.length).toBe(1);
});

test('a user who stops a run now during the implementation gets the issue stopped with no hand-over and the state kept', async (t) => {
  const target = await harness(t, { stopNowDuring: 'implementer' });
  const report = await target.run();
  expect(report.outcome).toBe('stopped');
  expect(target.landed).toStrictEqual([]);
  expect(target.comments).toStrictEqual([]);
  expect((await target.state())?.handedOver).toBe(undefined);
  expect(target.labels.at(-1)?.label).toBe('status:in-progress');
});

test('a user who stops a run now during the second review gets the issue stopped with no hand-over, and the next run keeps the review rounds, check fixes and findings', async (t) => {
  const first = await harness(t, { pressDuring: 'reviewer', verdicts: [changes('Rename it.')] });
  expect((await first.run()).outcome).toBe('stopped');
  const before = (await first.state())!;
  const stopped = await harness(t, {
    saved: { ...before, ciFixes: 1 },
    issue: { ...ISSUE, labels: ['status:in-review'] },
    stopNowDuring: 'reviewer',
  });
  expect((await stopped.run()).outcome).toBe('stopped');
  const kept = (await stopped.state())!;
  expect(kept.handedOver).toBe(undefined);
  expect(kept.reviewRounds).toBe(before.reviewRounds);
  expect(kept.ciFixes).toBe(1);
  expect(kept.reviewLog).toStrictEqual(before.reviewLog);
  expect(
    stopped.events.some((record) => record.kind === 'hand-over' || record.reason === 'no verdict'),
  ).toBe(false);
  expect(stopped.comments).toStrictEqual([]);
});

test('a user who stops a run now during the reviewer of the last review round gets the round given back, and the next run reviews the change in that round with the last-round rule', async (t) => {
  const config = { maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 1 };
  const first = await harness(t, { config, stopNowDuring: 'reviewer' });
  expect((await first.run()).outcome).toBe('stopped');
  const saved = (await first.state())!;
  expect(saved.reviewRounds).toBe(0);
  const target = await harness(t, {
    saved,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    config,
    verdicts: [minor('The name is long.')],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(report.reason).not.toBe('review budget');
  expect(roles(target)).toStrictEqual(['reviewer']);
  expect(target.comments.some((body) => body.includes('review rounds was reached'))).toBe(false);
  expect(target.closed).toStrictEqual([7]);
});

function stopNowDuringVerdictComment(target: Harness): void {
  const commentOnIssue = target.context.ports.commentOnIssue;
  target.context.ports.commentOnIssue = async (repo, issue, body) => {
    if (body.includes('### next-issue · Review:')) {
      target.stopNow();
      throw new Error('gh was killed');
    }
    return commentOnIssue(repo, issue, body);
  };
}

test('a user who stops a run now while the verdict of a review round goes on the issue gets the round given back, and the next run reviews that round again and fixes its findings', async (t) => {
  const first = await harness(t, { verdicts: [changes('Rename it.')] });
  stopNowDuringVerdictComment(first);
  expect((await first.run()).outcome).toBe('stopped');
  const saved = (await first.state())!;
  expect(saved.reviewRounds).toBe(0);
  expect(saved.reviewLog).toStrictEqual([]);
  const target = await harness(t, {
    saved,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    verdicts: [changes('Rename it.'), APPROVE],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(report.reviewRounds).toBe(2);
  expect(roles(target)).toStrictEqual(['reviewer', 'fixer', 'reviewer']);
});

test('a user who stops a run now while the verdict of the last review round goes on the issue gets no review budget hand-over from the next run, which reviews the change in that round', async (t) => {
  const config = { maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 1 };
  const first = await harness(t, { config, verdicts: [changes('Rename it.')] });
  stopNowDuringVerdictComment(first);
  expect((await first.run()).outcome).toBe('stopped');
  const target = await harness(t, {
    saved: (await first.state())!,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    config,
    verdicts: [minor('The name is long.')],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(report.reason).not.toBe('review budget');
  expect(roles(target)).toStrictEqual(['reviewer']);
  expect(target.closed).toStrictEqual([7]);
});

test('a user who stops a run now while the review fixer of the round before the last runs gets the round given back, and the next run reviews the fixed change in the last round', async (t) => {
  const config = { maxPreApprovalReviewRounds: 2, maxPostApprovalReviewRounds: 2 };
  const first = await harness(t, {
    config,
    verdicts: [changes('Rename it.')],
    stopNowDuring: 'fixer',
  });
  expect((await first.run()).outcome).toBe('stopped');
  const saved = (await first.state())!;
  expect(saved.reviewRounds).toBe(0);
  expect(saved.reviewLog).toStrictEqual([]);
  const target = await harness(t, {
    saved,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    config,
    verdicts: [changes('Rename it.'), APPROVE],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(report.reason).not.toBe('review budget');
  expect(roles(target)).toStrictEqual(['reviewer', 'fixer', 'reviewer']);
  expect(target.closed).toStrictEqual([7]);
});

test('a user who stops a run now while the fixer of the failed checks on main runs gets the check fix given back, and the next run fixes them with no revert or hand-over', async (t) => {
  const config = { maxCiFixes: 1 };
  const first = await harness(t, { config, baseChecks: ['fail'], stopNowDuring: 'fixer' });
  expect((await first.run()).outcome).toBe('stopped');
  const saved = (await first.state())!;
  expect(saved.ciFixes).toBe(0);
  const target = await harness(t, {
    saved,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    config,
    baseMoved: true,
    baseChecks: ['fail', 'pass'],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(report.reason).not.toBe('check budget');
  expect(roles(target)).toStrictEqual(['fixer']);
  expect((await target.state())?.handedOver).toBe(undefined);
  expect(target.closed).toStrictEqual([7]);
});

test('a user who stops a run now while the fixer of the failed checks on main runs gets no other issue landed by the next run until the stopped issue fixes the checks', async (t) => {
  const first = await harness(t, { baseChecks: ['fail'], stopNowDuring: 'fixer' });
  expect((await first.run()).outcome).toBe('stopped');
  const root = first.context.repo.root;
  await olderIssueBlocked(t, root);
  const resumed = await harness(t, {
    root,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    baseMoved: true,
    baseChecks: ['fail', 'pass'],
  });
  expect((await resumed.run()).outcome).toBe('done');
  expect(roles(resumed)).toStrictEqual(['fixer']);
  const next = await harness(t, { root, issue: { ...ISSUE, number: 5 } });
  expect((await next.run()).outcome).toBe('done');
  expect(next.landed.length).toBe(1);
});

test('a user who stops a run now during the setup command gets the issue stopped with no hand-over, and the next run keeps the review rounds, fix counts and findings', async (t) => {
  const first = await harness(t, { pressDuring: 'reviewer', verdicts: [changes('Rename it.')] });
  expect((await first.run()).outcome).toBe('stopped');
  const before = { ...(await first.state())!, ciFixes: 1, commitFixes: 1 };
  const stopped = await harness(t, {
    saved: before,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    stopNowDuringSetup: true,
  });
  const report = await stopped.run();
  expect(report.outcome).toBe('stopped');
  expect(report.reason).not.toBe('setup failed');
  const kept = (await stopped.state())!;
  expect(kept.handedOver).toBe(undefined);
  expect(kept.reviewRounds).toBe(before.reviewRounds);
  expect(kept.ciFixes).toBe(1);
  expect(kept.commitFixes).toBe(1);
  expect(kept.reviewLog).toStrictEqual(before.reviewLog);
  expect(
    stopped.events.some(
      (record) =>
        record.kind === 'setup.fail' ||
        record.kind === 'hand-over' ||
        record.reason === 'setup failed',
    ),
  ).toBe(false);
  expect(stopped.comments).toStrictEqual([]);
  const next = await harness(t, {
    saved: kept,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    pressDuring: 'reviewer',
    verdicts: [changes('Rename it again.')],
  });
  expect((await next.run()).outcome).toBe('stopped');
  const resumed = (await next.state())!;
  expect(resumed.reviewRounds).toBe(before.reviewRounds + 1);
  expect(resumed.ciFixes).toBe(1);
  expect(resumed.commitFixes).toBe(1);
  expect(resumed.reviewLog.slice(0, before.reviewLog.length)).toStrictEqual(before.reviewLog);
});

test('a user who stops a run now while a new issue is claimed, after GitHub applied the in-progress label, gets the next run to resume that issue', async (t) => {
  const first = await harness(t, { stopNowOnLabel: 'status:in-progress' });
  expect((await first.run()).outcome).toBe('stopped');
  const saved = await first.state();
  const issue = { ...ISSUE, labels: ['status:in-progress'] };
  const target = await harness(t, { saved, issue });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.closed).toStrictEqual([7]);
});

async function stopDuringLanding(t: TestContext, plan: Plan): Promise<IssueState> {
  const first = await harness(t, plan);
  const ports = first.context.ports;
  ports.startMerge = async () => {
    first.stopNow();
    throw new Error('The run stopped.');
  };
  expect((await first.run()).outcome).toBe('stopped');
  expect(first.landed).toStrictEqual([]);
  return (await first.state())!;
}

test('a user who stops a run now while a change approved in the last review round lands gets it landed by the next run with no review budget hand-over', async (t) => {
  const config = { maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 1 };
  const saved = await stopDuringLanding(t, { config });
  const issue = { ...ISSUE, labels: ['status:in-review'] };
  const target = await harness(t, { saved, issue, config });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(report.reason).not.toBe('review budget');
  expect(roles(target)).toStrictEqual([]);
  expect(target.landed.length).toBe(1);
  expect(target.closed).toStrictEqual([7]);
});

test('a user who stops a run now while a change approved in an earlier review round lands gets it landed by the next run with no new review', async (t) => {
  const saved = await stopDuringLanding(t, {});
  const issue = { ...ISSUE, labels: ['status:in-review'] };
  const target = await harness(t, { saved, issue });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual([]);
  expect(target.comments.some((body) => body.startsWith('### next-issue · Review:'))).toBe(false);
  expect(target.landed.length).toBe(1);
});

test('a user whose approved change is handed over during its landing gets it reviewed again when the issue resumes', async (t) => {
  const first = await harness(t, { pushRejects: 3 });
  expect((await first.run()).outcome).toBe('needs-human');
  const saved = (await first.state())!;
  const target = await harness(t, { saved, issue: { ...ISSUE, labels: [] } });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual(['reviewer']);
});

test('a user who stops a run after approval and finds the branch advanced gets the new commit reviewed before it lands', async (t) => {
  const saved = await stopDuringLanding(t, {});
  const issue = { ...ISSUE, labels: ['status:in-review'] };
  const target = await harness(t, {
    saved,
    issue,
    head: Number(saved.approvedHead) + 1,
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual(['reviewer']);
});

async function stopDuringRead(t: TestContext, plan: Plan, read: 'openBlockers' | 'threadComments') {
  const target = await harness(t, plan);
  target.context.ports[read] = async () => {
    target.stopNow();
    throw new Error('gh issue view failed with code 130');
  };
  const report = await target.run();
  const kinds = target.events.map((record) => record.kind);
  return { report, kinds };
}

test('a user who stops a run now while the blockers of a new issue are read gets that issue ended as stopped, not failed', async (t) => {
  const { report, kinds } = await stopDuringRead(t, {}, 'openBlockers');
  expect(report.outcome).toBe('stopped');
  expect(kinds.includes('issue.stop')).toBeTruthy();
  expect(!kinds.includes('issue.error')).toBeTruthy();
});

test('a user who stops a run now while the hand-over answer of a needs-human issue is read gets that issue ended as stopped, not failed', async (t) => {
  const issue = { ...ISSUE, labels: ['status:needs-human'] };
  const { report, kinds } = await stopDuringRead(t, { issue }, 'threadComments');
  expect(report.outcome).toBe('stopped');
  expect(kinds.includes('issue.stop')).toBeTruthy();
  expect(!kinds.includes('issue.error')).toBeTruthy();
});

test('a user whose blockers read fails with no stop gets that issue ended as failed', async (t) => {
  const target = await harness(t);
  target.context.ports.openBlockers = async () => {
    throw new Error('gh: HTTP 500');
  };
  const report = await target.run();
  expect(report.outcome).toBe('error');
  expect(target.events.some((record) => record.kind === 'issue.error')).toBeTruthy();
});

test('a user who stops a run now while the hand-over answer of a resumed needs-human issue is read gets its saved review rounds and check fixes in the report', async (t) => {
  const first = await harness(t, { pressDuring: 'reviewer', verdicts: [changes('Rename it.')] });
  expect((await first.run()).outcome).toBe('stopped');
  const saved = { ...(await first.state())!, ciFixes: 1, handedOver: true };
  const issue = { ...ISSUE, labels: ['status:needs-human'] };
  const { report } = await stopDuringRead(t, { saved, issue }, 'threadComments');
  expect(report.outcome).toBe('stopped');
  expect(report.reviewRounds).toBe(saved.reviewRounds);
  expect(report.ciFixes).toBe(1);
});

test('a user who stops a run now while the failed jobs on main are rerun gets the issue stopped with the check fixes kept, and the next run reruns them before any fixer', async (t) => {
  const first = await harness(t, { baseChecks: ['fail'] });
  first.context.ports.rerunFailedCi = async (_repo, sha) => {
    first.reruns.push(sha);
    first.stopNow();
    throw new Error('The run stopped.');
  };
  expect((await first.run()).outcome).toBe('stopped');
  expect(first.events.some((record) => record.kind === 'ci-checks.rerun-failed')).toBe(false);
  const saved = (await first.state())!;
  expect(saved.ciFixes).toBe(0);
  expect(saved.landed).toStrictEqual(['2']);
  const target = await harness(t, {
    saved,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    baseMoved: true,
    baseChecks: ['fail'],
    rerunChecks: ['pass'],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.reruns).toStrictEqual(['2']);
  expect(roles(target)).toStrictEqual([]);
});

test('a user who stops a run now while the harness waits for the rerun failed jobs on main to restart gets the issue stopped, and the next run, which finds the run rerun on GitHub, sends a new failure to the fixer with no second rerun', async (t) => {
  const first = await harness(t, { baseChecks: ['fail'] });
  first.context.ports.rerunFailedCi = async (_repo, sha, _branch, started) => {
    first.reruns.push(sha);
    started?.({ id: 41, attempt: 1 });
    first.stopNow();
    throw new Error('The run stopped.');
  };
  expect((await first.run()).outcome).toBe('stopped');
  expect(first.events.some((record) => record.kind === 'ci-checks.rerun-failed')).toBe(false);
  const saved = (await first.state())!;
  expect(saved.ciFixes).toBe(0);
  const target = await harness(t, {
    saved,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    baseMoved: true,
    baseChecks: ['fail', 'pass'],
    rerunDone: ['2'],
  });
  await target.run();
  expect(target.reruns).toStrictEqual([]);
  expect(roles(target)).toStrictEqual(['fixer']);
});

test('a user who stops a run now after GitHub applied the done label, before the close, gets the next run to close the issue and remove its state, worktree and branch with no new push or hand-over', async (t) => {
  const first = await harness(t, { stopNowOnLabel: 'status:done' });
  expect((await first.run()).outcome).toBe('stopped');
  expect(first.closed).toStrictEqual([]);
  const saved = await first.state();
  const target = await harness(t, { saved, issue: { ...ISSUE, labels: ['status:done'] } });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.closed).toStrictEqual([7]);
  expect(await target.state()).toBe(undefined);
  expect(target.deleted).toStrictEqual(['7']);
  expect(await target.context.ports.findWorktree(target.context.repo, 7, '7')).toBe(undefined);
  expect(roles(target)).toStrictEqual([]);
  expect(target.landed).toStrictEqual([]);
  expect(target.reverts).toStrictEqual([]);
  expect(target.comments).toStrictEqual([]);
});

test('a user who stops a run now after the issue is closed, before its state file goes away, gets the next run to remove its state, worktree and branches with no new push, label, close or hand-over', async (t) => {
  const first = await harness(t, { disputes: ['7-dispute'] });
  first.context.ports.disputeBranches = async () => {
    first.stopNow();
    throw new Error('The run stopped.');
  };
  expect((await first.run()).outcome).toBe('stopped');
  expect(first.closed).toStrictEqual([7]);
  const saved = await first.state();
  expect(saved?.closing).toBe(true);
  const closedIssue = { ...ISSUE, labels: ['status:done'] };
  const target = await harness(t, {
    saved,
    open: [],
    closed: [closedIssue],
    disputes: ['7-dispute'],
  });
  const issues = await pendingIssues(target.context);
  expect(issues.map((entry) => entry.number)).toStrictEqual([7]);
  const report = await processIssue(target.context, issues[0]!);
  expect(report.outcome).toBe('done');
  expect(await target.state()).toBe(undefined);
  expect(target.deleted).toStrictEqual(['7', '7-dispute']);
  expect(await target.context.ports.findWorktree(target.context.repo, 7, '7')).toBe(undefined);
  expect(target.closed).toStrictEqual([]);
  expect(target.labels).toStrictEqual([]);
  expect(roles(target)).toStrictEqual([]);
  expect(target.landed).toStrictEqual([]);
  expect(target.reverts).toStrictEqual([]);
  expect(target.comments).toStrictEqual([]);
});

test('a user whose issue was handed over after a failed close gets the next run to leave it waiting for a person, with no new close or hand-over', async (t) => {
  const first = await harness(t);
  first.context.ports.closeIssue = async () => {
    throw new Error('gh: HTTP 502');
  };
  expect((await first.run()).outcome).toBe('error');
  const saved = await first.state();
  expect(saved?.handedOver).toBe(true);
  const target = await harness(t, {
    saved,
    issue: { ...ISSUE, labels: ['status:done', 'status:needs-human'] },
  });
  const report = await target.run();
  expect(report.outcome).toBe('skipped');
  expect(target.closed).toStrictEqual([]);
  expect(target.labels).toStrictEqual([]);
  expect(target.comments).toStrictEqual([]);
});

async function interruptWorker(t: TestContext, target: Harness): Promise<void> {
  const kills = vi.spyOn(process, 'kill').mockImplementation((() => true) as never);
  void target.run();
  await target.hung;
  stopChildren('SIGINT');
  expect(kills.mock.calls.at(-1)).toStrictEqual([process.pid, 'SIGINT']);
  kills.mockRestore();
}

test('a user who interrupts the worker during the reviewer of the last review round finds the round given back in the state file, and the next run reviews the change in that round with the last-round rule', async (t) => {
  const config = { maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 1 };
  const first = await harness(t, { config, hangDuring: 'reviewer' });
  await interruptWorker(t, first);
  const saved = (await first.state())!;
  expect(saved.reviewRounds).toBe(0);
  const target = await harness(t, {
    saved,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    config,
    verdicts: [minor('The name is long.')],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual(['reviewer']);
  expect(target.closed).toStrictEqual([7]);
});

test('a user who interrupts the worker while the fixer of the failed checks on main runs finds the check fix given back in the state file', async (t) => {
  const first = await harness(t, { baseChecks: ['fail'], hangDuring: 'fixer' });
  await interruptWorker(t, first);
  expect((await first.state())?.ciFixes).toBe(0);
});

test('a user who interrupts the worker while the review fixer runs finds the review round given back in the state file', async (t) => {
  const first = await harness(t, { verdicts: [changes('Rename it.')], hangDuring: 'fixer' });
  await interruptWorker(t, first);
  const saved = (await first.state())!;
  expect(saved.reviewRounds).toBe(0);
  expect(saved.reviewLog).toStrictEqual([]);
});

test('a user who interrupts the worker while the logs of the failed checks on main are read finds the check fix given back in the state file', async (t) => {
  const first = await harness(t, { baseChecks: ['fail'], hangDuring: 'logs' });
  await interruptWorker(t, first);
  expect((await first.state())?.ciFixes).toBe(0);
});

test('a user who sends SIGTERM to a command-line run while a command runs during the reviewer finds the review round given back in the state file', async (t) => {
  const first = await harness(t, { hangDuring: 'reviewer' });
  const kills = vi.spyOn(process, 'kill').mockImplementation((() => true) as never);
  void first.run();
  await first.hung;
  const unwatch = watch(999_999);
  process.emit('SIGTERM', 'SIGTERM');
  unwatch();
  await new Promise(setImmediate);
  expect(kills.mock.calls.at(-1)).toStrictEqual([process.pid, 'SIGTERM']);
  kills.mockRestore();
  expect((await first.state())?.reviewRounds).toBe(0);
});

test('a user who sends SIGTERM to a command-line run while an agent runs and no command runs sees the agent stopped before the run exits', () => {
  const listeners = process.listenerCount('SIGTERM');
  const order: string[] = [];
  const kills = vi.spyOn(process, 'kill').mockImplementation(((
    pid: number,
    signal: NodeJS.Signals,
  ) => {
    order.push(`kill ${pid === process.pid ? 'self' : pid} ${signal}`);
    return true;
  }) as never);
  const release = onStop(() => order.push('agent stopped'));
  process.emit('SIGTERM', 'SIGTERM');
  release();
  kills.mockRestore();
  expect(order).toStrictEqual(['agent stopped', 'kill self SIGTERM']);
  expect(process.listenerCount('SIGTERM')).toBe(listeners);
});

test('a user whose terminal closes (SIGHUP) on a command-line run while the reviewer agent runs finds the review round given back in the state file', async (t) => {
  const first = await harness(t, { hangDuring: 'reviewer' });
  const kills = vi.spyOn(process, 'kill').mockImplementation((() => true) as never);
  void first.run();
  await first.hung;
  const release = onStop(() => undefined);
  process.emit('SIGHUP', 'SIGHUP');
  release();
  expect(kills.mock.calls.at(-1)).toStrictEqual([process.pid, 'SIGHUP']);
  kills.mockRestore();
  expect((await first.state())?.reviewRounds).toBe(0);
});

test('a user whose terminal closes (SIGHUP) on a command-line run while an agent runs and no command runs sees the agent stopped before the run exits', () => {
  const listeners = process.listenerCount('SIGHUP');
  const order: string[] = [];
  const kills = vi.spyOn(process, 'kill').mockImplementation(((
    pid: number,
    signal: NodeJS.Signals,
  ) => {
    order.push(`kill ${pid === process.pid ? 'self' : pid} ${signal}`);
    return true;
  }) as never);
  const release = onStop(() => order.push('agent stopped'));
  process.emit('SIGHUP', 'SIGHUP');
  release();
  kills.mockRestore();
  expect(order).toStrictEqual(['agent stopped', 'kill self SIGHUP']);
  expect(process.listenerCount('SIGHUP')).toBe(listeners);
});

test('a user whose terminal closes (SIGHUP) on a command-line run while a command runs sees its process group stopped before the run exits', async () => {
  const listeners = process.listenerCount('SIGHUP');
  const kills = vi.spyOn(process, 'kill').mockImplementation((() => true) as never);
  const unwatch = watch(999_999);
  process.emit('SIGHUP', 'SIGHUP');
  unwatch();
  await new Promise(setImmediate);
  expect(kills.mock.calls).toStrictEqual([
    [-999_999, 'SIGHUP'],
    [process.pid, 'SIGHUP'],
  ]);
  kills.mockRestore();
  expect(process.listenerCount('SIGHUP')).toBe(listeners);
});

test('a user who interrupts the worker while the merge conflict fixer runs finds the check fix given back in the state file', async (t) => {
  const first = await harness(t, { merges: [['src/a.ts']], hangDuring: 'fixer' });
  await interruptWorker(t, first);
  expect((await first.state())?.ciFixes).toBe(0);
});

async function killWorkerWithAnotherGroup(t: TestContext, target: Harness): Promise<void> {
  const kills = vi.spyOn(process, 'kill').mockImplementation((() => true) as never);
  const run = target.run();
  await target.hung;
  const unwatch = watch(999_999);
  stopChildren('SIGTERM');
  target.failHung();
  await run.catch(() => undefined);
  unwatch();
  await new Promise(setImmediate);
  kills.mockRestore();
}

const SECOND_ROUND = { saved: SAVED, issue: { ...ISSUE, labels: ['status:in-review'] } };

test('a user who kills the worker while the review fixer of round 2 runs and another process group still runs finds only round 2 given back in the state file', async (t) => {
  const first = await harness(t, {
    ...SECOND_ROUND,
    verdicts: [changes('Rename it.')],
    hangDuring: 'fixer',
  });
  await killWorkerWithAnotherGroup(t, first);
  const saved = (await first.state())!;
  expect(saved.reviewRounds).toBe(1);
  expect(saved.reviewLog).toStrictEqual(SAVED.reviewLog);
});

test('a user who kills the worker while the merge conflict fixer runs and another process group still runs finds one check fix given back in the state file', async (t) => {
  const first = await harness(t, { ...SECOND_ROUND, merges: [['src/a.ts']], hangDuring: 'fixer' });
  await killWorkerWithAnotherGroup(t, first);
  expect((await first.state())?.ciFixes).toBe(SAVED.ciFixes);
});

test('a user who stops a run now while the review fixer of round 2 runs finds only round 2 given back in the state file', async (t) => {
  const first = await harness(t, {
    ...SECOND_ROUND,
    verdicts: [changes('Rename it.')],
    stopNowDuring: 'fixer',
  });
  expect((await first.run()).outcome).toBe('stopped');
  const saved = (await first.state())!;
  expect(saved.reviewRounds).toBe(1);
  expect(saved.reviewLog).toStrictEqual(SAVED.reviewLog);
});

test('a user who interrupts the worker while the failed jobs on main are rerun gets a next run that reruns them before any fixer', async (t) => {
  const first = await harness(t, { baseChecks: ['fail'], hangDuring: 'rerun' });
  await interruptWorker(t, first);
  const saved = (await first.state())!;
  const target = await harness(t, {
    saved,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    baseMoved: true,
    baseChecks: ['fail'],
    rerunChecks: ['pass'],
  });
  expect((await target.run()).outcome).toBe('done');
  expect(target.reruns).toStrictEqual(['2']);
  expect(roles(target)).toStrictEqual([]);
});

test('a user whose run log cannot be written gets the run stopped as asked, with the state kept', async (t) => {
  const target = await harness(t, { pressDuring: 'implementer', runLogFails: true });
  const written: string[] = [];
  vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
    written.push(String(chunk));
    return true;
  }) as never);
  const report = await target.run();
  expect(report.outcome).toBe('stopped');
  expect((await target.state())?.phase).toBe('implemented');
  expect(target.events.some((record) => record.kind === 'issue.end')).toBeTruthy();
  await sleep(50);
  expect(written.filter((line) => line.includes('ENOSPC')).length).toBe(1);
});
