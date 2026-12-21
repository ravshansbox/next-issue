import { expect, type TestContext, test } from 'vitest';
import { clones, git } from './clones.mts';
import { harness, ISSUE } from './harness.mts';
import { failDiscard, landedNames, remoteMain, useGit, writeFiles } from './real-git.mts';
import { tempDir } from './temp-dir.mts';

async function stoppedReview(t: TestContext): Promise<{ root: string; other: string }> {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const first = await harness(t, { root: repo.root, stopNowDuring: 'reviewer' });
  useGit(first, async () => undefined);
  const { ports } = first.context;
  const runAgent = ports.runAgent;
  ports.runAgent = async (recorder, request) => {
    if (request.name === 'reviewer') {
      await writeFiles(request.cwd, { 'reviewer.txt': 'reviewer\n' });
      await git(request.cwd, 'add', '-A');
      await git(request.cwd, 'commit', '-q', '-m', 'reviewer');
    }
    return runAgent(recorder, request);
  };
  expect((await first.run()).outcome).toBe('stopped');
  return { root: repo.root, other };
}

test('a person who adds a commit to an issue handed over after a stop during the review gets that commit reviewed and landed by the retry', async (t) => {
  const { root, other } = await stoppedReview(t);
  const issue = { ...ISSUE, labels: ['status:in-review'] };
  const failed = await harness(t, {
    root,
    issue,
    setupCode: 1,
  });
  useGit(failed, async () => undefined);
  expect((await failed.run()).reason).toBe('setup failed');
  const worktree = await tempDir();
  await git(root, 'worktree', 'add', '-q', worktree, '7');
  await writeFiles(worktree, { 'person.txt': 'person\n' });
  await git(worktree, 'add', '-A');
  await git(worktree, 'commit', '-q', '-m', 'person fix');
  await git(root, 'worktree', 'remove', worktree);
  const retry = await harness(t, { root, issue: { ...ISSUE, labels: [] } });
  useGit(retry, async () => undefined);
  expect((await retry.run()).outcome).toBe('done');
  const review = retry.prompts.find((entry) => entry.role === 'reviewer');
  expect(review?.prompt ?? '').toMatch(/person\.txt/);
  const landed = await remoteMain(other);
  const files = (await git(other, 'ls-tree', '--name-only', landed)).split('\n');
  expect(files).toStrictEqual(['a.txt', 'implementer.txt', 'person.txt']);
});

test('a user who stops a run during the review and resumes it gets the reviewer commit thrown away and only the change landed', async (t) => {
  const { root, other } = await stoppedReview(t);
  const resumed = await harness(t, { root, issue: { ...ISSUE, labels: ['status:in-review'] } });
  useGit(resumed, async () => undefined);
  expect((await resumed.run()).outcome).toBe('done');
  const landed = await remoteMain(other);
  const files = (await git(other, 'ls-tree', '--name-only', landed)).split('\n');
  expect(files).toStrictEqual(['a.txt', 'implementer.txt']);
});

test('a user who answers a hand-over after a failed cleanup of the reviewer commit gets no reviewer edits landed', async (t) => {
  const { root, other } = await stoppedReview(t);
  const failed = await harness(t, { root, issue: { ...ISSUE, labels: ['status:in-review'] } });
  useGit(failed, async () => undefined);
  failDiscard(failed, 1);
  const report = await failed.run();
  expect(report.outcome).toBe('error');
  expect(report.reason).toBe('git reset --hard failed');
  const worktree = await tempDir();
  await git(root, 'worktree', 'add', '-q', worktree, '7');
  await writeFiles(worktree, { 'person.txt': 'person\n' });
  await git(worktree, 'add', '-A');
  await git(worktree, 'commit', '-q', '-m', 'person fix');
  await git(root, 'worktree', 'remove', worktree);
  const retry = await harness(t, { root, issue: { ...ISSUE, labels: [] } });
  useGit(retry, async () => undefined);
  expect((await retry.run()).outcome).toBe('done');
  const review = retry.prompts.find((entry) => entry.role === 'reviewer');
  expect(review?.prompt ?? '').not.toMatch(/reviewer\.txt/);
  expect(review?.prompt ?? '').toMatch(/person\.txt/);
  const landed = await remoteMain(other);
  const files = (await git(other, 'ls-tree', '--name-only', landed)).split('\n');
  expect(files).toStrictEqual(['a.txt', 'implementer.txt', 'person.txt']);
});

test('a user who answers a hand-over whose reviewer edits stayed on the branch gets nothing landed until the branch is back at the saved commit', async (t) => {
  const { root, other } = await stoppedReview(t);
  const failed = await harness(t, { root, issue: { ...ISSUE, labels: ['status:in-review'] } });
  useGit(failed, async () => undefined);
  failDiscard(failed, 2);
  expect((await failed.run()).outcome).toBe('error');
  const worktree = await tempDir();
  await git(root, 'worktree', 'add', '-q', worktree, '7');
  await writeFiles(worktree, { 'person.txt': 'person\n' });
  await git(worktree, 'add', '-A');
  await git(worktree, 'commit', '-q', '-m', 'person fix');
  await git(root, 'worktree', 'remove', worktree);
  const retry = await harness(t, { root, issue: { ...ISSUE, labels: [] } });
  useGit(retry, async () => undefined);
  const report = await retry.run();
  expect(report.outcome).toBe('error');
  expect(report.reason ?? '').toMatch(/Put the branch back at/);
  expect(await landedNames(other)).toStrictEqual(['a.txt']);
  const branch = (await git(root, 'ls-tree', '--name-only', '7')).split('\n');
  expect(branch.includes('reviewer.txt')).toBeTruthy();
  expect(branch.includes('person.txt')).toBeTruthy();
  const back = (await retry.state())?.reviewing;
  expect(back).not.toBe(undefined);
  await git(root, 'branch', '-f', '7', back!);
  const again = await harness(t, { root, issue: { ...ISSUE, labels: [] } });
  useGit(again, async () => undefined);
  expect((await again.run()).outcome).toBe('done');
  const landed = await remoteMain(other);
  const files = (await git(other, 'ls-tree', '--name-only', landed)).split('\n');
  expect(files).toStrictEqual(['a.txt', 'implementer.txt']);
});
