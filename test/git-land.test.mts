import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { runChildren, stopRunChildren, withRunChildren } from '../src/shared/children.mts';
import { HookError } from '../src/shared/git-commit.mts';
import {
  baseMoved,
  BranchConflict,
  pushBranch,
  pushToBase,
  reapplyRevert,
  type Revert,
  revertOnBase,
  squashOnto,
} from '../src/worker/git-land.mts';
import { commitMerge, startMerge } from '../src/worker/git-merge.mts';
import { isLanded, isOnBase, type Repo, deleteRemoteBranch } from '../src/shared/git.mts';
import { addWorktree } from '../src/shared/worktree.mts';
import { clones, commit, git } from './clones.mts';
import { tempDir } from './temp-dir.mts';

async function branch(): Promise<{ path: string; other: string; repo: Repo }> {
  const { repo, other } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  await git(path, 'config', 'user.name', 't');
  await git(path, 'config', 'user.email', 't@t');
  await commit(path, 'b.txt');
  await commit(path, 'c.txt');
  return { path, other, repo };
}

test('the worker squashes the change into one commit on top of the base and lands it there', async () => {
  const { path, other } = await branch();
  await commit(other, 'd.txt');
  await git(other, 'push', '-q', 'origin', 'main');
  const before = await git(path, 'rev-parse', 'HEAD');
  expect((await startMerge(path, 'main', 'origin')).files).toStrictEqual([]);
  const merge = { before, target: 'origin/main', files: [], branch: '3' };
  expect(await commitMerge(path, merge, 'chore: merge')).toBe(true);
  expect(await squashOnto(path, 'origin/main', 'feat: add b and c')).toBe(true);
  expect(await git(path, 'rev-parse', 'HEAD^')).toBe(await git(path, 'rev-parse', 'origin/main'));
  expect(await git(path, 'log', '-1', '--format=%s')).toBe('feat: add b and c');
  expect((await pushToBase(path, 'origin', 'main', 'HEAD')).pushed).toBe(true);
  await git(other, 'pull', '-q', 'origin', 'main');
  expect(await git(other, 'rev-parse', 'HEAD')).toBe(await git(path, 'rev-parse', 'HEAD'));
});

test('a user with push.followTags enabled lands a change without publishing a local release tag', async () => {
  const { path, other } = await branch();
  await git(path, 'config', 'push.followTags', 'true');
  await git(path, 'tag', '-a', 'v1.0.0', '-m', 'Release draft', 'origin/main');

  expect(await squashOnto(path, 'origin/main', 'feat: add b and c')).toBe(true);
  expect(await pushToBase(path, 'origin', 'main', 'HEAD')).toStrictEqual({ pushed: true });
  await git(other, 'fetch', '-q', 'origin');
  expect(await git(other, 'rev-parse', 'origin/main')).toBe(await git(path, 'rev-parse', 'HEAD'));
  expect(await git(other, 'ls-remote', '--tags', 'origin', 'refs/tags/v1.0.0')).toBe('');
  expect(await git(path, 'cat-file', '-t', 'refs/tags/v1.0.0')).toBe('tag');
  expect(await git(path, 'config', '--get', 'push.followTags')).toBe('true');
});

test('the worker pushes the issue branch, pushes it again after a squash rewrote it, and deletes it from the remote', async () => {
  const { path, other, repo } = await branch();
  expect((await pushBranch(path, 'origin', '3', '')).pushed).toBe(true);
  const first = await git(path, 'rev-parse', 'HEAD');
  await git(other, 'fetch', '-q', 'origin');
  expect(await git(other, 'rev-parse', 'origin/3')).toBe(first);
  expect(await squashOnto(path, 'origin/main', 'feat: add b and c')).toBe(true);
  expect((await pushBranch(path, 'origin', '3', first)).pushed).toBe(true);
  await git(other, 'fetch', '-q', 'origin');
  expect(await git(other, 'rev-parse', 'origin/3')).toBe(await git(path, 'rev-parse', 'HEAD'));
  expect(await deleteRemoteBranch(repo, 'origin', '3', await git(path, 'rev-parse', 'HEAD'))).toBe(
    true,
  );
  await git(other, 'fetch', '-q', '--prune', 'origin');
  await expect(git(other, 'rev-parse', '--verify', 'origin/3')).rejects.toThrow();
});

test('a user with push.followTags enabled gets an issue branch backup without publishing a local release tag', async () => {
  const { path, other } = await branch();
  await git(path, 'config', 'push.followTags', 'true');
  await git(path, 'tag', '-a', 'v1.0.0', '-m', 'Release draft', 'origin/main');

  expect((await pushBranch(path, 'origin', '3', '')).pushed).toBe(true);
  expect(await git(other, 'ls-remote', '--heads', 'origin', 'refs/heads/3')).toMatch(
    /refs\/heads\/3$/,
  );
  expect(await git(other, 'ls-remote', '--tags', 'origin', 'refs/tags/v1.0.0')).toBe('');
  expect(await git(path, 'cat-file', '-t', 'refs/tags/v1.0.0')).toBe('tag');
  expect(await git(path, 'config', '--get', 'push.followTags')).toBe('true');
});

test('a user with push.followTags enabled gets the remote issue branch deleted without publishing a local release tag', async () => {
  const { path, other, repo } = await branch();
  await git(path, 'config', 'push.followTags', 'true');
  const head = await git(path, 'rev-parse', 'HEAD');
  await git(path, 'tag', '-a', 'v1.0.0', '-m', 'Release draft', head);

  expect((await pushBranch(path, 'origin', '3', '')).pushed).toBe(true);
  expect(await deleteRemoteBranch(repo, 'origin', '3', head)).toBe(true);
  await git(other, 'fetch', '-q', '--prune', 'origin');
  await expect(git(other, 'rev-parse', '--verify', 'origin/3')).rejects.toThrow();
  expect(await git(other, 'ls-remote', '--tags', 'origin', 'refs/tags/v1.0.0')).toBe('');
  expect(await git(path, 'cat-file', '-t', 'refs/tags/v1.0.0')).toBe('tag');
  expect(await git(path, 'config', '--get', 'push.followTags')).toBe('true');
});

test('the worker refuses to delete the remote issue branch after a person pushed a commit to it', async () => {
  const { path, other, repo } = await branch();
  expect((await pushBranch(path, 'origin', '3', '')).pushed).toBe(true);
  const first = await git(path, 'rev-parse', 'HEAD');
  await git(other, 'fetch', '-q', 'origin');
  await git(other, 'checkout', '-q', '-B', '3', 'origin/3');
  const personal = await commit(other, 'person.txt');
  await git(other, 'push', '-q', 'origin', '3');

  expect(await deleteRemoteBranch(repo, 'origin', '3', first)).toBe(false);
  expect(await git(other, 'ls-remote', 'origin', 'refs/heads/3')).toBe(`${personal}\trefs/heads/3`);
});

test('the worker pushes the issue branch even when a pre-push hook of the project would refuse it', async () => {
  const { path, other } = await branch();
  const hooks = join(path, '..', 'hooks');
  await mkdir(hooks, { recursive: true });
  await writeFile(join(hooks, 'pre-push'), '#!/bin/sh\necho work in progress >&2\nexit 1\n');
  await chmod(join(hooks, 'pre-push'), 0o755);
  await git(path, 'config', 'core.hooksPath', hooks);
  expect((await pushBranch(path, 'origin', '3', '')).pushed).toBe(true);
  await git(other, 'fetch', '-q', 'origin');
  expect(await git(other, 'rev-parse', 'origin/3')).toBe(await git(path, 'rev-parse', 'HEAD'));
});

test('the worker deletes the issue branch from the remote even when a pre-push hook of the project would refuse it', async () => {
  const { path, other, repo } = await branch();
  expect((await pushBranch(path, 'origin', '3', '')).pushed).toBe(true);
  const hooks = join(path, '..', 'hooks');
  await mkdir(hooks, { recursive: true });
  await writeFile(join(hooks, 'pre-push'), '#!/bin/sh\necho work in progress >&2\nexit 1\n');
  await chmod(join(hooks, 'pre-push'), 0o755);
  await git(repo.root, 'config', 'core.hooksPath', hooks);
  expect(await deleteRemoteBranch(repo, 'origin', '3', await git(path, 'rev-parse', 'HEAD'))).toBe(
    true,
  );
  await git(other, 'fetch', '-q', '--prune', 'origin');
  await expect(git(other, 'rev-parse', '--verify', 'origin/3')).rejects.toThrow();
});

test('the worker makes no squash commit for a change that the base already holds', async () => {
  const { path } = await branch();
  await git(path, 'reset', '-q', '--hard', 'origin/main');
  const head = await git(path, 'rev-parse', 'HEAD');
  expect(await squashOnto(path, 'origin/main', 'feat: nothing')).toBe(false);
  expect(await git(path, 'rev-parse', 'HEAD')).toBe(head);
});

test('the worker squashes a change made only of new untracked files', async () => {
  const { path } = await branch();
  await git(path, 'reset', '-q', '--hard', 'origin/main');
  await writeFile(join(path, 'new.txt'), 'new\n');
  expect(await squashOnto(path, 'origin/main', 'feat: add new')).toBe(true);
  expect(await git(path, 'rev-parse', 'HEAD^')).toBe(await git(path, 'rev-parse', 'origin/main'));
  expect(await git(path, 'show', '--format=', '--name-only', 'HEAD')).toBe('new.txt');
});

test('the worker keeps the branch head when a pre-commit hook stops the squash, and a retry still squashes onto the base', async () => {
  const { path } = await branch();
  const head = await git(path, 'rev-parse', 'HEAD');
  const hooks = join(path, '..', 'hooks');
  await mkdir(hooks, { recursive: true });
  await writeFile(join(hooks, 'pre-commit'), '#!/bin/sh\necho lint fails >&2\nexit 1\n');
  await chmod(join(hooks, 'pre-commit'), 0o755);
  await git(path, 'config', 'core.hooksPath', hooks);
  await expect(squashOnto(path, 'origin/main', 'feat: add b and c')).rejects.toThrow(HookError);
  expect(await git(path, 'rev-parse', 'HEAD')).toBe(head);
  expect(await isLanded(path, 'main', 'origin')).toBe(false);
  await rm(join(hooks, 'pre-commit'));
  expect(await squashOnto(path, 'origin/main', 'feat: add b and c')).toBe(true);
  expect(await git(path, 'rev-parse', 'HEAD^')).toBe(await git(path, 'rev-parse', 'origin/main'));
  expect(await git(path, 'log', '-1', '--format=%s')).toBe('feat: add b and c');
});

test('the worker refuses to push a change that is behind the base', async () => {
  const { path, other } = await branch();
  await commit(other, 'd.txt');
  await git(other, 'push', '-q', 'origin', 'main');
  const push = await pushToBase(path, 'origin', 'main', 'HEAD');
  expect(push.pushed).toBe(false);
  expect(push.pushed ? '' : push.error).toMatch(/rejected/);
  await git(path, 'fetch', '-q', 'origin');
  expect(await baseMoved(path, 'main', 'origin')).toBe(true);
});

test('the worker gets the error of git when the remote refuses a push on an unchanged base, and sees the base did not move', async () => {
  const { path } = await branch();
  const hooks = join(path, '..', 'hooks');
  await mkdir(hooks, { recursive: true });
  await writeFile(join(hooks, 'pre-push'), '#!/bin/sh\necho permission denied >&2\nexit 1\n');
  await chmod(join(hooks, 'pre-push'), 0o755);
  await git(path, 'config', 'core.hooksPath', hooks);
  const push = await pushToBase(path, 'origin', 'main', 'HEAD');
  expect(push.pushed).toBe(false);
  expect(push.pushed ? '' : push.error).toMatch(/permission denied/);
  await git(path, 'fetch', '-q', 'origin');
  expect(await baseMoved(path, 'main', 'origin')).toBe(false);
});

test('the worker pushes a revert to the base and leaves the change on the branch on top of it', async () => {
  const { path, other } = await branch();
  await squashOnto(path, 'origin/main', 'feat: add b and c');
  await pushToBase(path, 'origin', 'main', 'HEAD');
  const landed = await git(path, 'rev-parse', 'HEAD');
  const saved: string[] = [];
  const confirmed: string[] = [];
  const pushed = await revertOnBase(path, {
    base: 'main',
    remote: 'origin',
    branch: '3',
    shas: [landed],
    message: 'revert: issue #3',
    reapply: 'feat: add b and c',
    pushing: async (sha) => {
      saved.push(sha);
    },
    confirmed: async (sha) => {
      confirmed.push(sha);
    },
  });
  expect(pushed).toBe('pushed');
  await git(other, 'pull', '-q', 'origin', 'main');
  expect(await git(other, 'log', '-1', '--format=%s')).toBe('revert: issue #3');
  expect(saved).toStrictEqual([await git(other, 'rev-parse', 'HEAD')]);
  expect(confirmed).toStrictEqual(saved);
  await expect(readFile(join(other, 'b.txt'))).rejects.toThrow();
  expect(await git(path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('3');
  expect(await git(path, 'rev-parse', 'HEAD^')).toBe(await git(other, 'rev-parse', 'HEAD'));
  expect(await readFile(join(path, 'b.txt'), 'utf8')).toBe('b.txt\n');
});

test('the worker puts the reverted change back on a branch that the base reset, and leaves a branch that already holds it', async () => {
  const { path } = await branch();
  await squashOnto(path, 'origin/main', 'feat: add b and c');
  await pushToBase(path, 'origin', 'main', 'HEAD');
  await git(path, 'checkout', '-q', '--detach');
  await git(path, 'revert', '--no-edit', 'HEAD');
  await pushToBase(path, 'origin', 'main', 'HEAD');
  const reverted = await git(path, 'rev-parse', 'HEAD');
  await git(path, 'checkout', '-q', '-B', '3', reverted);
  const reapply = {
    base: 'main',
    remote: 'origin',
    branch: '3',
    reverted,
    reapply: 'feat: add b and c',
  };
  expect(await reapplyRevert(path, reapply)).toBe(true);
  expect(await git(path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('3');
  expect(await git(path, 'rev-parse', 'HEAD^')).toBe(reverted);
  expect(await readFile(join(path, 'b.txt'), 'utf8')).toBe('b.txt\n');
  const head = await git(path, 'rev-parse', 'HEAD');
  expect(await reapplyRevert(path, reapply)).toBe(false);
  expect(await git(path, 'rev-parse', 'HEAD')).toBe(head);
});

test('the worker puts the branch back as it was when it cannot push a revert', async () => {
  const { path, other } = await branch();
  await squashOnto(path, 'origin/main', 'feat: add b and c');
  await pushToBase(path, 'origin', 'main', 'HEAD');
  const landed = await git(path, 'rev-parse', 'HEAD');
  await writeFile(join(path, 'stray.txt'), 'x\n');
  await git(other, 'pull', '-q', 'origin', 'main');
  await commit(other, 'd.txt');
  await git(other, 'push', '-q', 'origin', 'main');
  await git(path, 'remote', 'set-url', '--push', 'origin', join(path, 'missing.git'));
  const pushed = await revertOnBase(path, {
    base: 'main',
    remote: 'origin',
    branch: '3',
    shas: [landed],
    message: 'revert: issue #3',
    reapply: 'feat: add b and c',
    pushing: async () => {},
    confirmed: async () => {},
  });
  expect(pushed).toBe('failed');
  expect(await git(path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('3');
  expect(await git(path, 'rev-parse', 'HEAD')).toBe(landed);
});

async function landed(): Promise<{ path: string; other: string; sha: string }> {
  const { path, other } = await branch();
  await squashOnto(path, 'origin/main', 'feat: add b and c');
  await pushToBase(path, 'origin', 'main', 'HEAD');
  const sha = await git(path, 'rev-parse', 'HEAD');
  await git(other, 'pull', '-q', 'origin', 'main');
  return { path, other, sha };
}

function revertOf(sha: string): Revert {
  return {
    base: 'main',
    remote: 'origin',
    branch: '3',
    shas: [sha],
    message: 'revert: issue #3',
    reapply: 'feat: add b and c',
    pushing: async () => {},
    confirmed: async () => {},
  };
}

test('the worker rolls back a landed change and reapplies it when a commit hook needs a branch', async () => {
  const { path, other } = await branch();
  const hooks = join(path, '..', 'hooks');
  await mkdir(hooks, { recursive: true });
  await writeFile(
    join(hooks, 'prepare-commit-msg'),
    '#!/bin/sh\nset -e\nbranch=$(git symbolic-ref --short HEAD)\nprintf "\\nBranch: %s\\n" "$branch" >> "$1"\n',
    { mode: 0o755 },
  );
  await writeFile(join(hooks, 'commit-msg'), '#!/bin/sh\ngrep -qx "Branch: 3" "$1"\n', {
    mode: 0o755,
  });
  await git(path, 'config', 'core.hooksPath', hooks);
  expect(await squashOnto(path, 'origin/main', 'feat: add b and c')).toBe(true);
  expect(await git(path, 'log', '-1', '--format=%B')).toBe('feat: add b and c\n\nBranch: 3');
  expect(await pushToBase(path, 'origin', 'main', 'HEAD')).toStrictEqual({ pushed: true });
  const sha = await git(path, 'rev-parse', 'HEAD');

  expect(await revertOnBase(path, revertOf(sha))).toBe('pushed');
  await git(other, 'pull', '-q', 'origin', 'main');
  expect(await git(other, 'log', '-1', '--format=%B')).toBe('revert: issue #3');
  expect(await git(path, 'log', '-1', '--format=%B', '3')).toBe('feat: add b and c');
  expect(await git(path, 'rev-parse', '3^')).toBe(await git(other, 'rev-parse', 'HEAD'));
  await expect(readFile(join(other, 'b.txt'))).rejects.toThrow(
    expect.objectContaining({ code: 'ENOENT' }),
  );
  expect(await readFile(join(path, 'b.txt'), 'utf8')).toBe('b.txt\n');
});

test('the worker rolls back an ignored submodule update after failed CI and keeps the update on the issue branch', async () => {
  const dependency = await tempDir();
  await git(dependency, 'init', '-q', '-b', 'main');
  const before = await commit(dependency, 'old.txt');
  const { repo, other } = await clones();
  const { root } = repo;
  await git(root, 'config', 'user.name', 't');
  await git(root, 'config', 'user.email', 't@t');
  await git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', dependency, 'vendor');
  await git(root, 'config', '-f', '.gitmodules', 'submodule.vendor.ignore', 'all');
  await git(root, 'add', '.gitmodules');
  await git(root, 'commit', '-qm', 'Add dependency');
  await git(root, 'checkout', '-qb', '3');
  const after = await commit(dependency, 'new.txt');
  await git(root, 'update-index', '--cacheinfo', `160000,${after},vendor`);
  await git(root, 'commit', '-qm', 'Update dependency');
  const sha = await git(root, 'rev-parse', 'HEAD');
  await git(root, 'push', '-q', 'origin', 'HEAD:main');

  expect(await revertOnBase(root, { ...revertOf(sha), reapply: 'fix: update dependency' })).toBe(
    'pushed',
  );
  await git(other, 'fetch', '-q', 'origin');
  expect(await git(other, 'rev-parse', 'origin/main:vendor')).toBe(before);
  expect(await git(root, 'rev-parse', '3:vendor')).toBe(after);
});

test('the worker aborts a revert that conflicts with the base and puts the branch back', async () => {
  const { path, other, sha } = await landed();
  await writeFile(join(other, 'b.txt'), 'changed\n');
  await git(other, 'commit', '-q', '-am', 'change b');
  await git(other, 'push', '-q', 'origin', 'main');
  expect(await revertOnBase(path, revertOf(sha))).toBe('failed');
  expect(await git(path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('3');
  expect(await git(path, 'rev-parse', 'HEAD')).toBe(sha);
  expect(await git(path, 'status', '--porcelain')).toBe('');
  await expect(git(path, 'rev-parse', '-q', '--verify', 'REVERT_HEAD')).rejects.toThrow();
});

test('the worker pushes nothing for a change that the base already reverted and puts the change back on the branch on top of the base', async () => {
  const { path, other, sha } = await landed();
  await git(other, 'revert', '--no-edit', sha);
  await git(other, 'push', '-q', 'origin', 'main');
  const base = await git(other, 'rev-parse', 'HEAD');
  expect(await revertOnBase(path, revertOf(sha))).toBe('already reverted');
  await git(other, 'fetch', '-q', 'origin');
  expect(await git(other, 'rev-parse', 'origin/main')).toBe(base);
  expect(await git(path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('3');
  expect(await git(path, 'rev-parse', 'HEAD^')).toBe(base);
  expect(await git(path, 'log', '-1', '--format=%s')).toBe('feat: add b and c');
  expect(await readFile(join(path, 'b.txt'), 'utf8')).toBe('b.txt\n');
  expect(await git(path, 'status', '--porcelain')).toBe('');
});

async function failCommits(path: string): Promise<void> {
  await git(path, 'config', 'commit.gpgSign', 'true');
  await git(path, 'config', 'gpg.program', 'false');
}

test('the worker puts the branch back when the revert commit fails', async () => {
  const { path, sha } = await landed();
  await failCommits(path);
  await expect(revertOnBase(path, revertOf(sha))).rejects.toThrow();
  expect(await git(path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('3');
  expect(await git(path, 'rev-parse', 'HEAD')).toBe(sha);
});

test('the worker reports the commit error when the revert commit fails and the branch cannot be checked out again', async () => {
  const { path, sha } = await landed();
  await failCommits(path);
  await expect(revertOnBase(path, { ...revertOf(sha), branch: 'missing' })).rejects.toThrow(
    expect.toSatisfy((error: Error) => {
      expect(error.message).not.toMatch(/missing/);
      expect(error.message).toMatch(/commit/);
      return true;
    }),
  );
});

test('the worker reports the stop and puts the branch back when the run stops before the revert push', async () => {
  const { path, sha } = await landed();
  const children = runChildren();
  const pushing = async () => stopRunChildren(children);
  await expect(
    withRunChildren(children, () => revertOnBase(path, { ...revertOf(sha), pushing })),
  ).rejects.toThrow(/The run stopped\./);
  expect(await git(path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('3');
  expect(await git(path, 'rev-parse', 'HEAD')).toBe(sha);
});

test('a user who adds a commit after the worker records a revert gets the recorded revert on the base without that commit', async () => {
  const { path, other, sha } = await landed();
  const recorded: string[] = [];
  const pushing = async (reverted: string) => {
    recorded.push(reverted);
    await commit(path, 'later.txt');
  };
  expect(await revertOnBase(path, { ...revertOf(sha), pushing })).toBe('pushed');
  await git(other, 'pull', '-q', 'origin', 'main');
  expect([await git(other, 'rev-parse', 'HEAD')]).toStrictEqual(recorded);
  await expect(readFile(join(other, 'later.txt'))).rejects.toThrow();
});

test('the worker retries a revert push that loses a race on the new base tip', async () => {
  const { path, other, sha } = await landed();
  const hooks = join(path, '..', 'hooks');
  await mkdir(hooks, { recursive: true });
  const marker = join(hooks, 'raced');
  await writeFile(
    join(hooks, 'pre-push'),
    [
      '#!/bin/sh',
      `[ -f '${marker}' ] && exit 0`,
      `touch '${marker}'`,
      'unset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE',
      `git -C '${other}' -c user.name=t -c user.email=t@t commit -q --allow-empty -m race`,
      `git -C '${other}' push -q origin main`,
      '',
    ].join('\n'),
  );
  await chmod(join(hooks, 'pre-push'), 0o755);
  await git(path, 'config', 'core.hooksPath', hooks);
  expect(await revertOnBase(path, revertOf(sha))).toBe('pushed');
  await git(other, 'pull', '-q', 'origin', 'main');
  expect(await git(other, 'log', '-2', '--format=%s')).toBe('revert: issue #3\nrace');
  expect(await git(path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('3');
  expect(await git(path, 'rev-parse', 'HEAD^')).toBe(await git(other, 'rev-parse', 'HEAD'));
});

test('the worker runs a refusing pre-push hook once when a revert push fails on a base that did not move', async () => {
  const { path, sha } = await landed();
  const hooks = join(path, '..', 'hooks');
  await mkdir(hooks, { recursive: true });
  const runs = join(hooks, 'runs');
  await writeFile(
    join(hooks, 'pre-push'),
    ['#!/bin/sh', `echo run >> '${runs}'`, 'echo refused >&2', 'exit 1', ''].join('\n'),
  );
  await chmod(join(hooks, 'pre-push'), 0o755);
  await git(path, 'config', 'core.hooksPath', hooks);
  expect(await revertOnBase(path, revertOf(sha))).toBe('failed');
  expect(await readFile(runs, 'utf8')).toBe('run\n');
  expect(await git(path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('3');
  expect(await git(path, 'rev-parse', 'HEAD')).toBe(sha);
});

async function pushLandsAndFails(path: string, after = ''): Promise<void> {
  const hooks = join(path, '..', 'hooks');
  await mkdir(hooks, { recursive: true });
  await writeFile(
    join(hooks, 'pre-push'),
    [
      '#!/bin/sh',
      'git push -q --no-verify origin HEAD:refs/heads/main || exit 0',
      after,
      'exit 1',
      '',
    ].join('\n'),
  );
  await chmod(join(hooks, 'pre-push'), 0o755);
  await git(path, 'config', 'core.hooksPath', hooks);
}

test('the worker treats a revert as landed when its push lands although git push reports a failure', async () => {
  const { path, other, sha } = await landed();
  await pushLandsAndFails(path);
  expect(await revertOnBase(path, revertOf(sha))).toBe('pushed');
  await git(other, 'pull', '-q', 'origin', 'main');
  expect(await git(other, 'log', '-2', '--format=%s')).toBe('revert: issue #3\nfeat: add b and c');
  expect(await git(path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('3');
  expect(await git(path, 'rev-parse', 'HEAD^')).toBe(await git(other, 'rev-parse', 'HEAD'));
  expect(await readFile(join(path, 'b.txt'), 'utf8')).toBe('b.txt\n');
});

test('the worker does not report a revert as landed when its push reports a failure and the fetch of the base fails', async () => {
  const { path, sha } = await landed();
  await pushLandsAndFails(path, `git config remote.origin.url '${join(path, 'missing.git')}'`);
  await expect(revertOnBase(path, revertOf(sha))).rejects.toThrow();
  expect(await git(path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('3');
  expect(await git(path, 'rev-parse', 'HEAD')).toBe(sha);
});

test('the worker leaves one revert on the base and the unlanded work on the branch when the branch conflicts with the reapply', async () => {
  const { path, other, sha } = await landed();
  await writeFile(join(path, 'a.txt'), 'fix\n');
  await git(path, 'commit', '-q', '-am', 'fix on the branch');
  await writeFile(join(other, 'a.txt'), 'main\n');
  await git(other, 'commit', '-q', '-am', 'edit on the main');
  await git(other, 'push', '-q', 'origin', 'main');
  const confirmed: string[] = [];
  await expect(
    revertOnBase(path, {
      ...revertOf(sha),
      confirmed: async (reverted) => {
        confirmed.push(reverted);
      },
    }),
  ).rejects.toThrow(BranchConflict);
  await git(other, 'pull', '-q', 'origin', 'main');
  expect(await revertSubjects(other)).toStrictEqual(['revert: issue #3']);
  expect(confirmed).toStrictEqual([await git(other, 'rev-parse', 'HEAD')]);
  expect(await git(path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('3');
  expect(await git(path, 'status', '--porcelain')).toBe('');
  expect(await readFile(join(path, 'a.txt'), 'utf8')).toBe('fix\n');
  await expect(
    reapplyRevert(path, {
      base: 'main',
      remote: 'origin',
      branch: '3',
      reverted: await git(other, 'rev-parse', 'HEAD'),
      reapply: 'feat: add b and c',
    }),
  ).rejects.toThrow(BranchConflict);
  expect(await revertSubjects(other)).toStrictEqual(['revert: issue #3']);
  expect(await git(path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('3');
  expect(await git(path, 'status', '--porcelain')).toBe('');
  expect(await readFile(join(path, 'a.txt'), 'utf8')).toBe('fix\n');
});

async function revertSubjects(other: string): Promise<string[]> {
  return (await git(other, 'log', '--format=%s', 'origin/main'))
    .split('\n')
    .filter((subject) => subject.startsWith('revert: '));
}

test('the worker tells a branch whose head the base already holds from one with a commit the base lacks', async () => {
  const { path, other } = await branch();
  expect(await isLanded(path, 'main', 'origin')).toBe(false);
  expect((await pushToBase(path, 'origin', 'main', 'HEAD')).pushed).toBe(true);
  await commit(other, 'd.txt');
  await git(other, 'pull', '-q', '--rebase', 'origin', 'main');
  await git(other, 'push', '-q', 'origin', 'main');
  await git(path, 'fetch', '-q', 'origin');
  await git(path, 'reset', '-q', '--hard', 'origin/main');
  expect(await isLanded(path, 'main', 'origin')).toBe(true);
  await commit(path, 'e.txt');
  expect(await isLanded(path, 'main', 'origin')).toBe(false);
});

test('the worker fetches the base and tells a commit pushed from elsewhere from one the base lacks', async () => {
  const { path, other } = await branch();
  const sha = await git(path, 'rev-parse', 'HEAD');
  expect(await isOnBase(path, 'main', 'origin', sha)).toBe(false);
  await git(path, 'push', '-q', other, 'HEAD:refs/heads/landed');
  await git(other, 'push', '-q', 'origin', 'landed:main');
  expect(await isOnBase(path, 'main', 'origin', sha)).toBe(true);
});
