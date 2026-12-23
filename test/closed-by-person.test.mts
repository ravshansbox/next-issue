import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { expect, type TestContext, test } from 'vitest';
import { type Config, parseConfig } from '../src/shared/config.mts';
import type { Issue } from '../src/shared/github.mts';
import { machineLabel } from '../src/shared/labels.mts';
import { type IssueState, newState } from '../src/shared/state.mts';
import type { IssueReport } from '../src/shared/summary.mts';
import { pendingIssues } from '../src/worker/pending.mts';
import { processIssue } from '../src/worker/pipeline.mts';
import { PORTS } from '../src/worker/ports.mts';
import { clones, commit, git } from './clones.mts';
import { fakeIssues } from './fake-gh.mts';
import { APPROVE, type Harness, HARNESS_COMMANDS, harness, ISSUE, roles } from './harness.mts';

async function closedRun(
  t: Parameters<typeof harness>[0],
  saved: IssueState | undefined,
): Promise<{ target: Harness; reports: IssueReport[] }> {
  const closedIssue: Issue = { ...ISSUE, labels: ['status:needs-human'] };
  const target = await harness(t, {
    saved,
    open: [],
    closed: [closedIssue],
    disputes: ['7-dispute-1'],
  });
  const reports: IssueReport[] = [];
  for (const issue of await pendingIssues(target.context)) {
    reports.push(await processIssue(target.context, issue));
  }
  return { target, reports };
}

function assertCleanedUp(target: Harness, reports: IssueReport[]): void {
  expect(reports.every((report) => report.outcome === 'skipped')).toBeTruthy();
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

test('a user who closes an issue that was handed over gets the next run to remove its state and worktree', async (t) => {
  const first = await harness(t, { commits: [false] });
  expect((await first.run()).outcome).toBe('needs-human');
  const saved = await first.state();
  expect(saved?.handedOver).toBe(true);
  const { target, reports } = await closedRun(t, saved);
  assertCleanedUp(target, reports);
  expect(await target.state()).toBe(undefined);
  expect(await target.context.ports.findWorktree(target.context.repo, 7, '7')).toBe(undefined);
});

test('a user who closes an issue whose hand-over came while it was closing gets the next run to remove its state', async (t) => {
  const first = await harness(t, { commits: [false] });
  await first.run();
  const saved = await first.state();
  expect(saved).not.toBe(undefined);
  const { target, reports } = await closedRun(t, { ...saved!, closing: true, handedOver: true });
  assertCleanedUp(target, reports);
  expect(await target.state()).toBe(undefined);
});

async function leftBehind(t: TestContext, labels: string[] = []) {
  const { repo } = await clones();
  const { root } = repo;
  const worktree = join(root, '.worktrees', 'next-issue-7');
  await git(root, 'worktree', 'add', '-q', '-b', '7', worktree, 'origin/main');
  const branchHead = await commit(worktree, 'worker.txt');
  const remoteHead = await commit(worktree, 'pushed-by-person.txt');
  await git(worktree, 'push', '-q', 'origin', '7');
  const localHead = await commit(worktree, 'unpushed.txt');
  await writeFile(join(worktree, 'uncommitted.txt'), 'mine\n');
  const asides = ['7-dispute-aaaaaaa', '7-detached-bbbbbbb', '7-kept-ccccccc'];
  for (const name of asides) {
    await git(root, 'branch', name, localHead);
  }
  for (const name of ['70', '8-kept-ccccccc']) {
    await git(root, 'branch', name, localHead);
  }
  const labelsOf = await fakeIssues(t, { 7: 'CLOSED' }, { 7: labels });
  const run = async (config: Partial<Config> = {}) => {
    const target = await harness(t, {
      root,
      config,
      saved: { ...newState(7, '7'), phase: 'review', handedOver: true, branchHead },
    });
    Object.assign(target.context.ports, PORTS);
    const reports: IssueReport[] = [];
    for (const issue of await pendingIssues(target.context)) {
      reports.push(await processIssue(target.context, issue));
    }
    expect(reports.map((report) => [report.outcome, report.reason])).toStrictEqual([
      ['skipped', 'closed'],
    ]);
    return target;
  };
  return { root, worktree, asides, remoteHead, localHead, labels: () => labelsOf(7), run };
}

async function localBranches(root: string): Promise<string[]> {
  return (await git(root, 'for-each-ref', '--format=%(refname:short)', 'refs/heads')).split('\n');
}

function assertLogged(target: Harness, branch: string, sha: string): void {
  expect(
    target.events.some((record) => {
      const values = Object.values(record).map(String);
      return values.includes(branch) && values.some((value) => value.startsWith(sha.slice(0, 7)));
    }),
    `a run log record of ${branch} at ${sha.slice(0, 7)}`,
  ).toBe(true);
}

test('a maintainer who closes an issue gets the next run to remove its state, dirty worktree and local and remote branches with unpushed commits, and to log each removed branch with its commit', async (t) => {
  const left = await leftBehind(t);
  const target = await left.run();
  expect(await target.state()).toBe(undefined);
  expect(existsSync(left.worktree)).toBe(false);
  expect((await localBranches(left.root)).sort()).toStrictEqual(['70', '8-kept-ccccccc', 'main']);
  expect(await git(left.root, 'ls-remote', 'origin', 'refs/heads/7')).toBe('');
  for (const branch of ['7', ...left.asides]) {
    assertLogged(target, branch, left.localHead);
  }
  assertLogged(target, '7', left.remoteHead);
  expect(target.comments).toStrictEqual([]);
  expect(target.reverts).toStrictEqual([]);
});

test('a maintainer who closes an issue gets the next run to remove the configured ready, in-progress, in-review and needs-human labels and keep the done, machine and other labels', async (t) => {
  const removed = ['queue', 'status:in-progress', 'status:in-review', 'status:needs-human'];
  const kept = ['status:done', machineLabel(hostname()), 'type: bug'];
  const left = await leftBehind(t, [...removed, ...kept]);
  const { labels } = parseConfig({ commands: HARNESS_COMMANDS });
  await left.run({ labels: { ...labels, ready: 'queue' } });
  expect(await left.labels()).toStrictEqual(kept);
});

test('a maintainer whose remote refuses to delete the branch of a closed issue gets everything else removed and the kept branch named in the run log', async (t) => {
  const left = await leftBehind(t, ['status:needs-human']);
  const remote = await git(left.root, 'remote', 'get-url', 'origin');
  await writeFile(join(remote, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const target = await left.run();
  expect(await git(left.root, 'ls-remote', 'origin', 'refs/heads/7')).toContain(left.remoteHead);
  expect(
    target.events.some(
      (record) => record['kind'] === 'branch.remote-kept' && record['branch'] === '7',
    ),
  ).toBe(true);
  expect(await target.state()).toBe(undefined);
  expect(existsSync(left.worktree)).toBe(false);
  expect((await localBranches(left.root)).sort()).toStrictEqual(['70', '8-kept-ccccccc', 'main']);
  expect(await left.labels()).toStrictEqual([]);
});

test('a maintainer who has branches of a closed issue checked out in their own worktrees keeps them and those worktrees while the next run removes the rest', async (t) => {
  const left = await leftBehind(t);
  const mine = join(left.root, '.worktrees', 'mine');
  await git(left.root, 'worktree', 'add', '-q', mine, '7-dispute-aaaaaaa');
  await git(left.root, 'checkout', '-q', '7-kept-ccccccc');
  await left.run();
  expect(existsSync(mine)).toBe(true);
  expect(await git(mine, 'branch', '--show-current')).toBe('7-dispute-aaaaaaa');
  expect(await git(left.root, 'branch', '--show-current')).toBe('7-kept-ccccccc');
  expect((await localBranches(left.root)).sort()).toStrictEqual([
    '7-dispute-aaaaaaa',
    '7-kept-ccccccc',
    '70',
    '8-kept-ccccccc',
    'main',
  ]);
  expect(existsSync(left.worktree)).toBe(false);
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

test('a user who closes an issue that a stop after the round left with its worktree gets the next run to remove its state and worktree', async (t) => {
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

test('a user who closes a stopped issue just after a run lists it as open gets the run to remove its state and worktree', async (t) => {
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
