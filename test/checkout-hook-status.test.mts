import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { discardChanges, type Repo, revision } from '../src/shared/git.mts';
import { addWorktree, restoreSquashWorktree } from '../src/shared/worktree.mts';
import {
  isRevertedOnBase,
  pushToBase,
  type Revert,
  revertOnBase,
  squashOnto,
} from '../src/worker/git-land.mts';
import { abortMerge, commitMerge } from '../src/worker/git-merge.mts';
import { clones, commit, git } from './clones.mts';
import { harness } from './harness.mts';
import { landedNames, useGit } from './real-git.mts';
import { tempDir } from './temp-dir.mts';

const INSTALLS_WHEN_LOCKFILE_CHANGED =
  '#!/bin/sh\ngit diff --name-only "$1" "$2" | grep -q "^package-lock.json$" && npm ci\n';

async function addPostCheckoutHook(root: string, script: string): Promise<void> {
  const hooks = join(root, '.git', 'hooks');
  await mkdir(hooks, { recursive: true });
  await writeFile(join(hooks, 'post-checkout'), script, { mode: 0o755 });
}

async function recordingHook(root: string): Promise<() => boolean> {
  const marker = join(await tempDir(), 'hook-ran');
  await addPostCheckoutHook(root, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
  return () => existsSync(marker);
}

async function issueWorktree(): Promise<{ repo: Repo; path: string }> {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  await git(path, 'config', 'user.name', 't');
  await git(path, 'config', 'user.email', 't@t');
  await commit(path, 'b.txt');
  return { repo, path };
}

async function landedChange(): Promise<{ repo: Repo; path: string; revert: Revert }> {
  const { repo, path } = await issueWorktree();
  await squashOnto(path, 'origin/main', 'feat: add b');
  await pushToBase(path, 'origin', 'main', 'HEAD');
  const revert = {
    base: 'main',
    remote: 'origin',
    branch: '3',
    shas: [await revision(path)],
    message: 'revert: issue #3',
    reapply: 'feat: add b',
    pushing: async () => {},
    confirmed: async () => {},
  };
  return { repo, path, revert };
}

function branchOf(path: string): Promise<string> {
  return git(path, 'rev-parse', '--abbrev-ref', 'HEAD');
}

test('a user whose post-checkout hook installs dependencies only when the lockfile changed gets the issue landed and done', async (t) => {
  const { repo, other } = await clones();
  await addPostCheckoutHook(repo.root, INSTALLS_WHEN_LOCKFILE_CHANGED);
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const target = await harness(t, { root: repo.root });
  useGit(target, async () => undefined);

  const report = await target.run();

  expect(report.outcome, `${report.reason}\n${target.comments.at(-1)}`).toBe('done');
  expect(await landedNames(other)).toContain('implementer.txt');
});

test('the worker commits a merge after an agent left the issue branch without running the post-checkout hook of the user', async () => {
  const { repo, path } = await issueWorktree();
  const head = await revision(path);
  await git(path, 'checkout', '-q', '-b', 'other');
  const hookRan = await recordingHook(repo.root);

  const committed = await commitMerge(
    path,
    { before: head, target: head, files: [], branch: '3' },
    'chore: merge',
  );

  expect(committed).toBe(false);
  expect(await branchOf(path)).toBe('3');
  expect(hookRan()).toBe(false);
});

test('the worker aborts a merge after an agent left the issue branch without running the post-checkout hook of the user', async () => {
  const { repo, path } = await issueWorktree();
  const head = await revision(path);
  await git(path, 'checkout', '-q', '-b', 'other');
  const hookRan = await recordingHook(repo.root);

  await abortMerge(path, head, '3');

  expect(await branchOf(path)).toBe('3');
  expect(hookRan()).toBe(false);
});

test('the worker reverts a landed change and puts it back on the issue branch without running the post-checkout hook of the user', async () => {
  const { repo, path, revert } = await landedChange();
  const hookRan = await recordingHook(repo.root);

  expect(await revertOnBase(path, revert)).toBe('pushed');

  expect(await branchOf(path)).toBe('3');
  expect(hookRan()).toBe(false);
});

test('the worker reverts a landed change and keeps the newer work of the issue branch without running the post-checkout hook of the user', async () => {
  const { repo, path, revert } = await landedChange();
  await commit(path, 'c.txt');
  const hookRan = await recordingHook(repo.root);

  expect(await revertOnBase(path, revert)).toBe('pushed');

  expect(await branchOf(path)).toBe('3');
  expect(existsSync(join(path, 'c.txt'))).toBe(true);
  expect(hookRan()).toBe(false);
});

test('the worker puts the issue branch back after it cannot push a revert without running the post-checkout hook of the user', async () => {
  const { repo, path, revert } = await landedChange();
  await git(path, 'remote', 'set-url', '--push', 'origin', join(path, 'missing.git'));
  const hookRan = await recordingHook(repo.root);

  expect(await revertOnBase(path, revert)).toBe('failed');

  expect(await branchOf(path)).toBe('3');
  expect(hookRan()).toBe(false);
});

test('the worker looks for a revert on the base without running the post-checkout hook of the user', async () => {
  const { repo, path, revert } = await landedChange();
  const hookRan = await recordingHook(repo.root);

  expect(await isRevertedOnBase(path, revert)).toBe(false);

  expect(await branchOf(path)).toBe('3');
  expect(hookRan()).toBe(false);
});

test('the worker restores the worktree of a resumed squash without running the post-checkout hook of the user', async () => {
  const { repo, path } = await issueWorktree();
  const squash = await revision(path);
  await git(path, 'checkout', '-q', '--detach');
  const hookRan = await recordingHook(repo.root);

  await restoreSquashWorktree(repo, 3, '3', squash);

  expect(await branchOf(path)).toBe('3');
  expect(hookRan()).toBe(false);
});

test('the worker still gets the error of git when git refuses to check out the issue branch', async () => {
  const { repo, path } = await issueWorktree();
  const head = await revision(path);
  await git(repo.root, 'checkout', '-q', '-b', 'held');

  await expect(discardChanges(path, head, 'held')).rejects.toThrow(
    /git .*checkout --force -B held .*failed[\s\S]*held/,
  );
});
