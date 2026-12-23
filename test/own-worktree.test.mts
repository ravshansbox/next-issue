import { existsSync } from 'node:fs';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type TestContext, test } from 'vitest';
import { clones, commit, git } from './clones.mts';
import { fakeIssues } from './fake-gh.mts';
import { harness, ISSUE } from './harness.mts';
import { landedFiles, useGit } from './real-git.mts';
import { newState } from '../src/shared/state.mts';
import { pendingIssues } from '../src/worker/pending.mts';
import { processIssue } from '../src/worker/pipeline.mts';
import { PORTS } from '../src/worker/ports.mts';

async function personWorktree(): Promise<{ root: string; mine: string; head: string }> {
  const { repo } = await clones();
  const mine = join(repo.root, '.worktrees', '7');
  await git(repo.root, 'worktree', 'add', '-q', '-b', '7', mine, 'origin/main');
  const head = await commit(mine, 'mine.txt');
  return { root: repo.root, mine: await realpath(mine), head };
}

async function claim(t: TestContext, root: string, labels: string[]) {
  const target = await harness(t, { root, issue: { ...ISSUE, labels } });
  useGit(target, async () => undefined);
  return { target, report: await target.run() };
}

test('a person whose clean worktree at .worktrees/7 holds branch 7 keeps it and the branch when a run claims issue 7 and hands it over', async (t) => {
  const { root, mine, head } = await personWorktree();
  const { target, report } = await claim(t, root, ['status:todo']);
  expect(report.outcome).toBe('error');
  expect(report.reason ?? '').toMatch(new RegExp(`worktree at ${mine} has branch 7 checked out`));
  expect(target.prompts).toStrictEqual([]);
  expect(existsSync(mine)).toBe(true);
  expect(await git(mine, 'branch', '--show-current')).toBe('7');
  expect(await git(mine, 'rev-parse', 'HEAD')).toBe(head);
});

test('a person who answers the hand-over of issue 7 without moving their worktree off branch 7 gets it refused again, with the worktree kept', async (t) => {
  const { root, mine, head } = await personWorktree();
  await claim(t, root, ['status:todo']);
  const { target, report } = await claim(t, root, []);
  expect(report.outcome).toBe('error');
  expect(report.reason ?? '').toMatch(new RegExp(`worktree at ${mine} has branch 7 checked out`));
  expect(target.prompts).toStrictEqual([]);
  expect(existsSync(mine)).toBe(true);
  expect(await git(mine, 'rev-parse', 'HEAD')).toBe(head);
});

test('a person who closes issue 7 after it was refused for their worktree on branch 7 keeps the worktree and branches while the next run removes the state file and status labels', async (t) => {
  const { root, mine, head } = await personWorktree();
  await claim(t, root, ['status:todo']);
  await git(mine, 'push', '-q', 'origin', '7');
  await git(root, 'branch', '7-dispute-1', head);
  const labelsOf = await fakeIssues(t, { 7: 'CLOSED' }, { 7: ['status:needs-human'] });
  const target = await harness(t, { root });
  Object.assign(target.context.ports, PORTS);
  const reports = [];
  for (const issue of await pendingIssues(target.context)) {
    reports.push(await processIssue(target.context, issue));
  }
  expect(reports.map((report) => report.outcome)).toStrictEqual(['skipped']);
  expect(await target.state()).toBe(undefined);
  expect(await labelsOf(7)).toStrictEqual([]);
  expect(existsSync(mine)).toBe(true);
  expect(await git(mine, 'branch', '--show-current')).toBe('7');
  expect(await git(mine, 'rev-parse', 'HEAD')).toBe(head);
  expect(await git(root, 'rev-parse', '7-dispute-1')).toBe(head);
  expect(await git(root, 'ls-remote', 'origin', 'refs/heads/7')).toContain(head);
});

test('a person whose worktree holds branch 7 keeps it and the branch when a run finds issue 7 closed right before the claim with no saved state', async (t) => {
  const { root, mine, head } = await personWorktree();
  const target = await harness(t, { root, closed: [ISSUE], disputes: ['7-dispute-1'] });
  useGit(target, async () => undefined);
  const report = await target.run();
  expect(report.outcome).toBe('skipped');
  expect(await target.state()).toBe(undefined);
  expect(target.deleted).toStrictEqual([]);
  expect(existsSync(mine)).toBe(true);
  expect(await git(mine, 'branch', '--show-current')).toBe('7');
  expect(await git(mine, 'rev-parse', 'HEAD')).toBe(head);
});

async function keptBranches(root: string): Promise<string[]> {
  const list = await git(root, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/7-kept-*');
  return list === '' ? [] : list.split('\n');
}

test('a person who moves their worktree off branch 7 and answers the hand-over keeps their unpushed commit on a 7-kept branch while issue 7 starts from the remote base', async (t) => {
  const { root, mine, head } = await personWorktree();
  await claim(t, root, ['status:todo']);
  await git(mine, 'checkout', '-q', '--detach');
  await claim(t, root, []);
  expect(await keptBranches(root)).toStrictEqual([`7-kept-${head.slice(0, 7)}`]);
  expect(await git(root, 'rev-parse', `7-kept-${head.slice(0, 7)}`)).toBe(head);
  expect(await git(root, 'rev-parse', '7')).toBe(await git(root, 'rev-parse', 'origin/main'));
});

test('a person who pushed branch 7, moves their worktree off it and answers the hand-over keeps their unpushed commit on a 7-kept branch while issue 7 starts from the remote branch', async (t) => {
  const { root, mine } = await personWorktree();
  await git(mine, 'push', '-q', 'origin', '7');
  const head = await commit(mine, 'unpushed.txt');
  await claim(t, root, ['status:todo']);
  await git(mine, 'checkout', '-q', '--detach');
  await claim(t, root, []);
  expect(await keptBranches(root)).toStrictEqual([`7-kept-${head.slice(0, 7)}`]);
  expect(await git(root, 'rev-parse', `7-kept-${head.slice(0, 7)}`)).toBe(head);
  const files = (await git(root, 'ls-tree', '--name-only', '7')).split('\n');
  expect(files.includes('mine.txt')).toBe(true);
  expect(files.includes('unpushed.txt')).toBe(false);
});

test('a run that claims issue 7 with a local branch 7 that has no commits beyond the remote base makes no 7-kept branch', async (t) => {
  const { repo } = await clones();
  await git(repo.root, 'branch', '7', 'origin/main');
  await claim(t, repo.root, ['status:todo']);
  expect(await keptBranches(repo.root)).toStrictEqual([]);
});

async function resumeWithPersonWorktree(t: TestContext) {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const mine = join(repo.root, '..', 'fix-7');
  await git(repo.root, 'worktree', 'add', '-q', '-b', '7', mine, 'origin/main');
  const head = await commit(mine, 'mine.txt');
  await writeFile(join(mine, 'mine.txt'), 'edited\n');
  await writeFile(join(mine, 'scratch.txt'), 'scratch\n');
  const resume = async () => {
    const target = await harness(t, {
      root: repo.root,
      issue: { ...ISSUE, labels: [] },
      saved: { ...newState(ISSUE.number, '7'), handedOver: true },
    });
    useGit(target, async () => undefined);
    return { target, report: await target.run() };
  };
  return { other, mine: await realpath(mine), head, resume };
}

test('a person whose worktree at ../fix-7 holds branch 7 with a commit and uncommitted files keeps it all when a run resumes issue 7 and hands it over', async (t) => {
  const { mine, head, resume } = await resumeWithPersonWorktree(t);
  const { target, report } = await resume();
  expect(report.outcome).toBe('error');
  expect(report.reason ?? '').toMatch(new RegExp(`worktree at ${mine} has branch 7 checked out`));
  expect(target.prompts).toStrictEqual([]);
  expect(target.deleted).toStrictEqual([]);
  expect(await git(mine, 'branch', '--show-current')).toBe('7');
  expect(await git(mine, 'rev-parse', 'HEAD')).toBe(head);
  expect(await readFile(join(mine, 'mine.txt'), 'utf8')).toBe('edited\n');
  expect(await readFile(join(mine, 'scratch.txt'), 'utf8')).toBe('scratch\n');
});

test('a person who moves their worktree at ../fix-7 off branch 7 gets issue 7 resumed and their commit landed without their uncommitted files', async (t) => {
  const { other, mine, resume } = await resumeWithPersonWorktree(t);
  await resume();
  await git(mine, 'checkout', '-q', '--detach');
  const { report } = await resume();
  expect(report.outcome).toBe('done');
  const landed = await landedFiles(other);
  expect(landed['mine.txt']).toBe('mine.txt');
  expect(landed['scratch.txt']).toBe(undefined);
  expect(await readFile(join(mine, 'scratch.txt'), 'utf8')).toBe('scratch\n');
});
