import { expect, type TestContext, test } from 'vitest';
import { clones, git } from './clones.mts';
import { type Harness, harness, ISSUE } from './harness.mts';
import { failDiscard, remoteMain, useGit, writeFiles } from './real-git.mts';
import { tempDir } from './temp-dir.mts';

async function stoppedChecks(t: TestContext): Promise<{ root: string; other: string }> {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const first = await harness(t, {
    root: repo.root,
    stopNowDuringCheck: true,
  });
  useGit(first, async () => undefined);
  expect((await first.run()).outcome).toBe('stopped');
  return { root: repo.root, other };
}

test('a person who adds a commit to an issue handed over after a stop during the local checks gets that commit reviewed and landed by the retry', async (t) => {
  const { root, other } = await stoppedChecks(t);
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

test('a user who stops a run during the local checks and resumes it gets the change landed', async (t) => {
  const { root, other } = await stoppedChecks(t);
  const resumed = await harness(t, { root, issue: { ...ISSUE, labels: ['status:in-review'] } });
  useGit(resumed, async () => undefined);
  expect((await resumed.run()).outcome).toBe('done');
  const landed = await remoteMain(other);
  const files = (await git(other, 'ls-tree', '--name-only', landed)).split('\n');
  expect(files).toStrictEqual(['a.txt', 'implementer.txt']);
});

function setupOutputOnChecks(target: Harness): void {
  const { ports } = target.context;
  const runSetup = ports.runSetup;
  let setups = 0;
  ports.runSetup = async (command: string, worktree: string, timeoutMs: number) => {
    setups += 1;
    if (setups === 3) {
      await writeFiles(worktree, { 'setup-output.txt': 'lock\n' });
    }
    return runSetup(command, worktree, timeoutMs);
  };
}

test('a user who answers a hand-over after a failed cleanup of the setup output gets no setup output landed', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const first = await harness(t, { root: repo.root });
  useGit(first, async () => undefined);
  setupOutputOnChecks(first);
  failDiscard(first, 1);
  const report = await first.run();
  expect(report.outcome).toBe('error');
  expect(report.reason).toBe('git reset --hard failed');
  const worktree = await tempDir();
  await git(repo.root, 'worktree', 'add', '-q', worktree, '7');
  await writeFiles(worktree, { 'person.txt': 'person\n' });
  await git(worktree, 'add', '-A');
  await git(worktree, 'commit', '-q', '-m', 'person fix');
  await git(repo.root, 'worktree', 'remove', worktree);
  const retry = await harness(t, { root: repo.root, issue: { ...ISSUE, labels: [] } });
  useGit(retry, async () => undefined);
  expect((await retry.run()).outcome).toBe('done');
  const review = retry.prompts.find((entry) => entry.role === 'reviewer');
  expect(review?.prompt ?? '').not.toMatch(/setup-output\.txt/);
  expect(review?.prompt ?? '').toMatch(/person\.txt/);
  const landed = await remoteMain(other);
  const files = (await git(other, 'ls-tree', '--name-only', landed)).split('\n');
  expect(files).toStrictEqual(['a.txt', 'implementer.txt', 'person.txt']);
});
