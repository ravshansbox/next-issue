import { expect, test } from 'vitest';
import type { Issue } from '../src/shared/github.mts';
import { pendingIssues } from '../src/worker/pending.mts';
import { processIssue } from '../src/worker/pipeline.mts';
import { type IssueState, newState } from '../src/shared/state.mts';
import { APPROVE, type Harness, harness, ISSUE, roles } from './harness.mts';
import type { IssueReport } from '../src/shared/summary.mts';
import { deleteBranch } from '../src/shared/git.mts';
import { deleteRemoteBranch } from '../src/worker/git-land.mts';
import { findWorktree, removeWorktree } from '../src/shared/worktree.mts';
import { clones, commit, git } from './clones.mts';

async function closedRun(
  t: Parameters<typeof harness>[0],
  saved: IssueState | undefined,
): Promise<{ target: Harness; reports: IssueReport[]; views: () => number }> {
  const closedIssue: Issue = { ...ISSUE, labels: ['status:needs-human'] };
  const target = await harness(t, {
    saved,
    open: [],
    closed: [closedIssue],
    disputes: ['7-dispute-1'],
  });
  let views = 0;
  const view = target.context.ports.viewIssue;
  target.context.ports.viewIssue = async (repo, number) => {
    views += 1;
    return view(repo, number);
  };
  const reports: IssueReport[] = [];
  for (const issue of await pendingIssues(target.context)) {
    reports.push(await processIssue(target.context, issue));
  }
  return { target, reports, views: () => views };
}

function assertCleanedUp(target: Harness, reports: IssueReport[]): void {
  expect(reports.every((report) => report.outcome === 'skipped')).toBeTruthy();
  expect(target.deleted).toStrictEqual([]);
  expect(roles(target)).toStrictEqual([]);
  expect(target.labels).toStrictEqual([]);
  expect(target.comments).toStrictEqual([]);
  expect(target.closed).toStrictEqual([]);
  expect(target.landed).toStrictEqual([]);
  expect(target.reverts).toStrictEqual([]);
  expect(
    !target.events.some((record) => record.kind === 'issue.end' || record.kind === 'issue.error'),
  ).toBeTruthy();
}

test('a user who closes an issue that was handed over keeps its branches while the next run removes its state and worktree', async (t) => {
  const first = await harness(t, { commits: [false] });
  expect((await first.run()).outcome).toBe('needs-human');
  const saved = await first.state();
  expect(saved?.handedOver).toBe(true);
  const { target, reports, views } = await closedRun(t, saved);
  assertCleanedUp(target, reports);
  expect(await target.state()).toBe(undefined);
  expect(await target.context.ports.findWorktree(target.context.repo, 7, '7')).toBe(undefined);
  const before = views();
  await pendingIssues(target.context);
  expect(views()).toBe(before);
});

test('a user who closes an issue whose hand-over came while it was closing keeps its branches while the next run removes its state', async (t) => {
  const first = await harness(t, { commits: [false] });
  await first.run();
  const saved = await first.state();
  expect(saved).not.toBe(undefined);
  const { target, reports } = await closedRun(t, { ...saved!, closing: true, handedOver: true });
  assertCleanedUp(target, reports);
  expect(await target.state()).toBe(undefined);
});

test('a maintainer who commits locally after a hand-over and closes the issue keeps their commit on the issue branch', async (t) => {
  const { repo } = await clones();
  await git(repo.root, 'checkout', '-qb', '7');
  const branchHead = await commit(repo.root, 'worker.txt');
  await git(repo.root, 'push', '-q', 'origin', '7');
  const personHead = await commit(repo.root, 'person.txt');
  await git(repo.root, 'checkout', '-q', 'main');
  const target = await harness(t, {
    root: repo.root,
    saved: { ...newState(7, '7'), phase: 'review', handedOver: true, branchHead },
    open: [],
    closed: [{ ...ISSUE, labels: ['status:needs-human'] }],
  });
  Object.assign(target.context.ports, {
    deleteBranch,
    deleteRemoteBranch,
    findWorktree,
    removeWorktree,
  });

  const issues = await pendingIssues(target.context);
  expect(issues.map((issue) => issue.number)).toStrictEqual([7]);
  const report = await processIssue(target.context, issues[0]!);
  expect(report.outcome).toBe('skipped');
  expect(report.reason).toBe('closed');
  expect(await target.state()).toBe(undefined);
  expect(await git(repo.root, 'branch', '--list', '7', '--format=%(objectname)')).toBe(personHead);
  expect(await git(repo.root, 'ls-remote', 'origin', 'refs/heads/7')).toBe(
    `${branchHead}\trefs/heads/7`,
  );
});

test('a user who closes an issue whose worktree cannot be removed keeps it and sees it logged while the run removes its state', async (t) => {
  const first = await harness(t, { pressDuring: 'implementer' });
  await first.run();
  const saved = await first.state();
  const target = await harness(t, {
    saved,
    open: [],
    closed: [ISSUE],
    disputes: ['7-dispute-1'],
  });
  target.context.ports.removeWorktree = async () => false;
  const reports: IssueReport[] = [];
  for (const issue of await pendingIssues(target.context)) {
    reports.push(await processIssue(target.context, issue));
  }
  expect(reports.map((report) => report.outcome)).toStrictEqual(['skipped']);
  expect(await target.state()).toBe(undefined);
  expect(await target.context.ports.findWorktree(target.context.repo, 7, '7')).not.toBe(undefined);
  expect(target.events.filter((record) => record.kind === 'worktree.kept').length).toBe(1);
});

test('a user who closes an issue that a stop after the round left with its worktree keeps its branches while the next run removes its state and worktree', async (t) => {
  const first = await harness(t, { pressDuring: 'implementer' });
  expect((await first.run()).outcome).toBe('stopped');
  const saved = await first.state();
  expect(saved).not.toBe(undefined);
  const { target, reports } = await closedRun(t, saved);
  assertCleanedUp(target, reports);
  expect(await target.state()).toBe(undefined);
  expect(await target.context.ports.findWorktree(target.context.repo, 7, '7')).toBe(undefined);
});

test('a user who closes an issue just after a run lists it as open gets the run to skip it as closed with no label, comment or agent', async (t) => {
  const target = await harness(t, { closed: [ISSUE] });
  const report = await target.run();
  expect(report.outcome).toBe('skipped');
  expect(report.reason).toBe('closed');
  expect(roles(target)).toStrictEqual([]);
  expect(target.labels).toStrictEqual([]);
  expect(target.comments).toStrictEqual([]);
  expect(target.closed).toStrictEqual([]);
});

test('a user who closes a stopped issue just after a run lists it as open keeps its branches while the run removes its state and worktree', async (t) => {
  const first = await harness(t, { pressDuring: 'implementer' });
  expect((await first.run()).outcome).toBe('stopped');
  const saved = await first.state();
  const target = await harness(t, { saved, closed: [ISSUE], disputes: ['7-dispute-1'] });
  const report = await target.run();
  assertCleanedUp(target, [report]);
  expect(report.reason).toBe('closed');
  expect(await target.state()).toBe(undefined);
  expect(await target.context.ports.findWorktree(target.context.repo, 7, '7')).toBe(undefined);
});

test('a person who closes an issue halted on a checks error gets the next run to log land.released with the reason closed and land another issue', async (t) => {
  const first = await harness(t, { verdicts: [APPROVE, APPROVE] });
  first.context.ports.waitForCiChecks = async () => {
    throw new Error('gh: API rate limit exceeded');
  };
  expect((await first.run()).reason).toBe('checks error');
  const { target } = await closedRun(t, await first.state());
  expect(
    target.events.some(
      (record) =>
        record['kind'] === 'land.released' &&
        record['issue'] === 7 &&
        record['reason'] === 'closed',
    ),
  ).toBeTruthy();
  const other = await harness(t, {
    root: target.context.repo.root,
    issue: { ...ISSUE, number: 8 },
  });
  expect((await other.run()).outcome).toBe('done');
  expect(other.landed.length).toBe(1);
});

test('a person who closes an issue that is not halted gets the next run to log no land.released', async (t) => {
  const first = await harness(t, { commits: [false] });
  await first.run();
  const { target } = await closedRun(t, await first.state());
  expect(!target.events.some((record) => record['kind'] === 'land.released')).toBeTruthy();
});

test('a person who closes a halted issue with nothing on the base gets the next run to log no land.released', async (t) => {
  const { target } = await closedRun(t, { ...newState(7, '7'), halted: true });
  expect(!target.events.some((record) => record['kind'] === 'land.released')).toBeTruthy();
});
