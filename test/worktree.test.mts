import { existsSync } from 'node:fs';
import { appendFile, chmod, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import {
  branchName,
  deleteBranch,
  isDirty,
  revision,
  deleteRemoteBranch,
} from '../src/shared/git.mts';
import { pushBranch } from '../src/worker/git-land.mts';
import { startMerge } from '../src/worker/git-merge.mts';
import { huntWorktree } from '../src/worker/hunt.mts';
import {
  addWorktree,
  fastForwardBase,
  findWorktree,
  removeWorktree,
  restoreSquashWorktree,
} from '../src/shared/worktree.mts';
import { clones, commit, git } from './clones.mts';
import { harness } from './harness.mts';
import { useGit } from './real-git.mts';
import { tempDir } from './temp-dir.mts';

test('the worker removes a clean issue worktree after setup initialises its submodule', async () => {
  const dependency = await tempDir();
  await git(dependency, 'init', '-q', '-b', 'main');
  await commit(dependency, 'dependency.txt');
  const { repo, other } = await clones();
  await git(other, '-c', 'protocol.file.allow=always', 'submodule', 'add', dependency, 'vendor');
  await git(other, 'commit', '-qm', 'Add dependency');
  await git(other, 'push', '-q', 'origin', 'main');

  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  await git(path, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init');
  expect(await git(path, 'status', '--porcelain', '--ignore-submodules=none')).toBe('');
  expect({ removed: await removeWorktree(repo, path), exists: existsSync(path) }).toStrictEqual({
    removed: true,
    exists: false,
  });
});

async function submoduleWorktree() {
  const dependency = await tempDir();
  await git(dependency, 'init', '-q', '-b', 'main');
  await commit(dependency, 'dependency.txt');
  const { repo, other } = await clones();
  await git(other, '-c', 'protocol.file.allow=always', 'submodule', 'add', dependency, 'vendor');
  await git(other, 'commit', '-qm', 'Add dependency');
  await git(other, 'push', '-q', 'origin', 'main');
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  await git(path, '-c', 'protocol.file.allow=always', 'submodule', 'update', '--init');
  return { dependency, repo, other, path };
}

test('the worker keeps a worktree whose initialised submodule has uncommitted changes', async () => {
  const { repo, path } = await submoduleWorktree();
  const unsaved = join(path, 'vendor', 'unsaved.txt');
  await writeFile(unsaved, 'unsaved\n');
  expect(await removeWorktree(repo, path)).toBe(false);
  expect(existsSync(path)).toBe(true);
  expect(await readFile(unsaved, 'utf8')).toBe('unsaved\n');
});

test('the worker keeps a worktree whose initialised submodule has a commit that is only local', async () => {
  const { repo, path } = await submoduleWorktree();
  const vendor = join(path, 'vendor');
  await writeFile(join(vendor, 'local.txt'), 'local\n');
  await git(vendor, 'add', 'local.txt');
  await git(vendor, 'commit', '-qm', 'local commit');
  await git(path, 'add', 'vendor');
  await git(path, 'commit', '-qm', 'record submodule');
  expect(await git(path, 'status', '--porcelain', '--ignore-submodules=none')).toBe('');
  expect(await removeWorktree(repo, path)).toBe(false);
  expect(existsSync(path)).toBe(true);
  expect(await readFile(join(vendor, 'local.txt'), 'utf8')).toBe('local\n');
});

test('the worker keeps a worktree whose initialised submodule commit looks published only from a stale tracking ref', async () => {
  const { repo, path } = await submoduleWorktree();
  const vendor = join(path, 'vendor');
  await writeFile(join(vendor, 'local.txt'), 'local\n');
  await git(vendor, 'add', 'local.txt');
  await git(vendor, 'commit', '-qm', 'local commit');
  await git(path, 'add', 'vendor');
  await git(path, 'commit', '-qm', 'record submodule');
  await git(
    vendor,
    'update-ref',
    'refs/remotes/origin/main',
    await git(vendor, 'rev-parse', 'HEAD'),
  );
  expect(await removeWorktree(repo, path)).toBe(false);
  expect(existsSync(path)).toBe(true);
  expect(await readFile(join(vendor, 'local.txt'), 'utf8')).toBe('local\n');
});

test('a user whose git config hides untracked files keeps an issue worktree and its untracked file when the worker removes it', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  await git(path, 'config', 'status.showUntrackedFiles', 'no');
  const unsaved = join(path, 'unsaved.txt');
  await writeFile(unsaved, 'unsaved\n');
  expect({ removed: await removeWorktree(repo, path), exists: existsSync(unsaved) }).toStrictEqual({
    removed: false,
    exists: true,
  });
  expect(await readFile(unsaved, 'utf8')).toBe('unsaved\n');
});

test('a user whose submodule git config hides untracked files keeps the issue worktree and the untracked submodule file when the worker removes it', async () => {
  const { repo, path } = await submoduleWorktree();
  const vendor = join(path, 'vendor');
  await git(vendor, 'config', 'status.showUntrackedFiles', 'no');
  const unsaved = join(vendor, 'unsaved.txt');
  await writeFile(unsaved, 'unsaved\n');
  expect({ removed: await removeWorktree(repo, path), exists: existsSync(unsaved) }).toStrictEqual({
    removed: false,
    exists: true,
  });
  expect(await readFile(unsaved, 'utf8')).toBe('unsaved\n');
});

test('a user whose git config hides untracked files still gets a clean issue worktree with an initialised submodule removed by the worker', async () => {
  const { repo, path } = await submoduleWorktree();
  await git(path, 'config', 'status.showUntrackedFiles', 'no');
  await git(join(path, 'vendor'), 'config', 'status.showUntrackedFiles', 'no');
  expect({ removed: await removeWorktree(repo, path), exists: existsSync(path) }).toStrictEqual({
    removed: true,
    exists: false,
  });
});

test('a user whose issue lands after setup initialises a clean submodule gets the issue worktree and local branch removed', async (t) => {
  const { repo } = await submoduleWorktree();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const target = await harness(t, { root: repo.root });
  useGit(target, async () => undefined);
  target.context.ports.deleteBranch = deleteBranch;
  target.context.ports.deleteRemoteBranch = deleteRemoteBranch;
  target.context.ports.runSetup = async () => {
    await git(
      join(repo.root, '.worktrees', 'next-issue-7'),
      '-c',
      'protocol.file.allow=always',
      'submodule',
      'update',
      '--init',
    );
    return { code: 0, stderr: '' };
  };

  const report = await target.run();

  expect(report.outcome).toBe('done');
  expect(existsSync(join(repo.root, '.worktrees', 'next-issue-7'))).toBe(false);
  expect(await git(repo.root, 'branch', '--list', '7')).toBe('');
});

test('the worker takes a branch that exists only on the remote for the worktree', async () => {
  const { repo, other } = await clones();
  await git(other, 'checkout', '-q', '-b', '3');
  const pushed = await commit(other, 'b.txt');
  await git(other, 'push', '-q', 'origin', '3');
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  expect(await revision(path)).toBe(pushed);
});

test('a user who starts issue 3 from a single-branch clone gets the remote issue commit and can back up work', async () => {
  const { repo, other } = await clones();
  await git(other, 'checkout', '-q', '-b', '3');
  const pushed = await commit(other, 'b.txt');
  await git(other, 'push', '-q', 'origin', '3');
  const remote = await git(repo.root, 'remote', 'get-url', 'origin');
  const singleBranch = join(repo.root, 'single-branch');
  await git(repo.root, 'clone', '-q', '--single-branch', '--branch', 'main', remote, singleBranch);

  const { path, remoteHead } = await addWorktree(
    { ...repo, root: singleBranch },
    3,
    '3',
    'main',
    'origin',
    true,
  );
  expect(await revision(path)).toBe(pushed);
  const backup = await commit(path, 'backup.txt');
  expect(await pushBranch(path, 'origin', '3', remoteHead)).toStrictEqual({ pushed: true });
  expect(await git(other, 'ls-remote', 'origin', 'refs/heads/3')).toBe(`${backup}\trefs/heads/3`);
});

test('the worker starts an issue at the default branch tip when the clone tracks only a feature branch', async () => {
  const { repo, other } = await clones();
  await git(other, 'checkout', '-q', '-b', 'feature');
  await commit(other, 'feature.txt');
  await git(other, 'push', '-q', 'origin', 'feature');
  await git(other, 'checkout', '-q', 'main');
  const base = await commit(other, 'base.txt');
  await git(other, 'push', '-q', 'origin', 'main');
  const remote = await git(repo.root, 'remote', 'get-url', 'origin');
  const singleBranch = join(repo.root, 'single-branch');
  await git(
    repo.root,
    'clone',
    '-q',
    '--single-branch',
    '--branch',
    'feature',
    remote,
    singleBranch,
  );
  const refspec = await git(singleBranch, 'config', 'remote.origin.fetch');

  const { path } = await addWorktree(
    { ...repo, root: singleBranch },
    3,
    '3',
    'main',
    'origin',
    true,
  );
  expect(await revision(path)).toBe(base);

  await commit(other, 'main.txt');
  await git(other, 'push', '-q', 'origin', 'main');
  await git(singleBranch, 'config', 'user.name', 't');
  await git(singleBranch, 'config', 'user.email', 't@t');
  await startMerge(path, 'main', 'origin');
  expect(await readFile(join(path, 'main.txt'), 'utf8')).toBe(
    await readFile(join(other, 'main.txt'), 'utf8'),
  );
  expect(await git(singleBranch, 'config', 'remote.origin.fetch')).toBe(refspec);
});

test('the worker takes a pushed issue branch on a custom remote for the worktree', async () => {
  const { repo, other } = await clones();
  const url = await git(repo.root, 'remote', 'get-url', 'origin');
  await git(repo.root, 'remote', 'add', 'upstream', url);
  await git(other, 'checkout', '-q', '-b', '3');
  const pushed = await commit(other, 'b.txt');
  await git(other, 'push', '-q', 'origin', '3');
  const { path } = await addWorktree(repo, 3, '3', 'main', 'upstream', false);
  expect(await revision(path)).toBe(pushed);
});

test('the worker fast-forwards a local branch that the remote left behind for the worktree', async () => {
  const { repo, other } = await clones();
  await git(repo.root, 'branch', '3', 'main');
  await git(other, 'checkout', '-q', '-b', '3');
  const pushed = await commit(other, 'b.txt');
  await git(other, 'push', '-q', 'origin', '3');
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  expect(await revision(path)).toBe(pushed);
});

test('a user who resumes an issue keeps their ignored config when the remote branch starts tracking it', async () => {
  const { repo, other } = await clones();
  await git(other, 'checkout', '-qb', '3');
  await writeFile(join(other, '.gitignore'), 'local.json\n');
  await git(other, 'add', '.gitignore');
  await git(other, 'commit', '-qm', 'ignore local config');
  await git(other, 'push', '-q', 'origin', '3');
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  await writeFile(join(path, 'local.json'), '{"port": 4321}\n');

  const pushed = await commit(other, 'other.txt');
  await git(other, 'push', '-q', 'origin', '3');
  const updated = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  expect(await revision(updated.path)).toBe(pushed);

  await writeFile(join(other, '.gitignore'), '');
  await writeFile(join(other, 'local.json'), '{"port": 8080}\n');
  await git(other, 'add', '.gitignore', 'local.json');
  await git(other, 'commit', '-qm', 'track default config');
  await git(other, 'push', '-q', 'origin', '3');

  await expect(addWorktree(repo, 3, '3', 'main', 'origin', false)).rejects.toThrow(
    /overwritten by merge/,
  );
  expect(await readFile(join(path, 'local.json'), 'utf8')).toBe('{"port": 4321}\n');
  expect(await revision(path)).toBe(pushed);
});

test('a user who starts issue 3 after its remote branch was deleted gets the base, not the deleted branch', async () => {
  const { repo, other } = await clones();
  await git(other, 'checkout', '-q', '-b', '3');
  await commit(other, 'b.txt');
  await git(other, 'push', '-q', 'origin', '3');
  await git(repo.root, 'fetch', '-q', 'origin');
  await git(other, 'push', '-q', 'origin', '--delete', '3');
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', true);
  expect(await revision(path)).toBe(await git(repo.root, 'rev-parse', 'origin/main'));
});

test('a user whose local branch 3 has drifted from the remote branch 3 is told it was not fast-forwarded', async () => {
  const { repo, other } = await clones();
  await git(repo.root, 'checkout', '-q', '-b', '3');
  const kept = await commit(repo.root, 'local.txt');
  await git(repo.root, 'checkout', '-q', 'main');
  await git(other, 'checkout', '-q', '-b', '3');
  await commit(other, 'remote.txt');
  await git(other, 'push', '-q', 'origin', '3');
  await expect(addWorktree(repo, 3, '3', 'main', 'origin', false)).rejects.toThrow(
    /Not possible to fast-forward/,
  );
  expect(await git(repo.root, 'rev-parse', '3')).toBe(kept);
});

test('the worker starts a new branch from the base for the worktree', async () => {
  const { repo } = await clones();
  const { path, baseUpdated } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  expect(await revision(path)).toBe(await revision(repo.root));
  expect(baseUpdated).toBe(true);
});

test('a user who starts issue 3 afresh gets the base branch instead of a stale local branch 3', async () => {
  const { repo, other } = await clones();
  await git(repo.root, 'checkout', '-q', '-b', '3');
  await commit(repo.root, 'stale.txt');
  await git(repo.root, 'checkout', '-q', 'main');
  await commit(other, 'b.txt');
  await git(other, 'push', '-q', 'origin', 'main');
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', true);
  expect(await revision(path)).toBe(await git(repo.root, 'rev-parse', 'origin/main'));
  expect(await git(path, 'branch', '--show-current')).toBe('3');
});

test('a user whose repository has a tag 3 on the base keeps the unpushed commit of local branch 3 on a kept branch when issue 3 starts afresh', async () => {
  const { repo } = await clones();
  await git(repo.root, 'tag', '3', 'main');
  await git(repo.root, 'checkout', '-q', '-b', '3');
  const unpushed = await commit(repo.root, 'unpushed.txt');
  await git(repo.root, 'checkout', '-q', 'main');
  await addWorktree(repo, 3, '3', 'main', 'origin', true);
  expect(await git(repo.root, 'rev-parse', `refs/heads/3-kept-${unpushed.slice(0, 7)}`)).toBe(
    unpushed,
  );
});

test('a user who starts issue 3 afresh while .worktrees/next-issue-3 holds uncommitted edits keeps them on a 3-kept branch', async () => {
  const { repo } = await clones();
  const { path: first } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  await git(first, 'config', 'user.name', 't');
  await git(first, 'config', 'user.email', 't@t');
  await commit(first, 'committed.txt');
  await writeFile(join(first, 'committed.txt'), 'edited\n');
  await writeFile(join(first, 'untracked.txt'), 'untracked\n');
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', true);
  expect(await revision(path)).toBe(await git(repo.root, 'rev-parse', 'origin/main'));
  const aside = await git(repo.root, 'branch', '--list', '3-kept-*', '--format=%(refname:short)');
  expect(aside).toMatch(/^3-kept-[0-9a-f]{7}$/);
  expect(await git(repo.root, 'show', `${aside}:committed.txt`)).toBe('edited');
  expect(await git(repo.root, 'show', `${aside}:untracked.txt`)).toBe('untracked');
});

test('a user who starts issue 3 afresh gets the remote branch 3 instead of a stale local branch 3', async () => {
  const { repo, other } = await clones();
  await git(repo.root, 'checkout', '-q', '-b', '3');
  await commit(repo.root, 'stale.txt');
  await git(repo.root, 'checkout', '-q', 'main');
  await git(other, 'checkout', '-q', '-b', '3');
  const pushed = await commit(other, 'b.txt');
  await git(other, 'push', '-q', 'origin', '3');
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', true);
  expect(await revision(path)).toBe(pushed);
});

test('a user whose own worktree at .worktrees/3 holds branch 3 keeps it, its edits and the branch when issue 3 starts afresh', async () => {
  const { repo } = await clones();
  const mine = join(repo.root, '.worktrees', '3');
  await git(repo.root, 'worktree', 'add', '-q', '-b', '3', mine, 'origin/main');
  const head = await commit(mine, 'mine.txt');
  await writeFile(join(mine, 'mine.txt'), 'edited\n');
  await writeFile(join(mine, 'untracked.txt'), 'untracked\n');
  await expect(addWorktree(repo, 3, '3', 'main', 'origin', true)).rejects.toThrow(
    new RegExp(`worktree at ${await realpath(mine)} has branch 3 checked out`),
  );
  expect(await git(mine, 'branch', '--show-current')).toBe('3');
  expect(await revision(mine)).toBe(head);
  expect(await readFile(join(mine, 'mine.txt'), 'utf8')).toBe('edited\n');
  expect(await readFile(join(mine, 'untracked.txt'), 'utf8')).toBe('untracked\n');
  expect(existsSync(join(repo.root, '.worktrees', 'next-issue-3'))).toBe(false);
});

test('a user who starts issue 3 afresh while .worktrees/next-issue-3 holds a stale branch 3 gets the base branch in it', async () => {
  const { repo } = await clones();
  const old = join(repo.root, '.worktrees', 'next-issue-3');
  await git(repo.root, 'worktree', 'add', '-q', '-b', '3', old, 'origin/main');
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  await commit(old, 'stale.txt');
  await writeFile(join(old, 'scratch.txt'), 'scratch\n');
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', true);
  expect(await realpath(path)).toBe(await realpath(old));
  expect(await revision(path)).toBe(await git(repo.root, 'rev-parse', 'origin/main'));
  expect(await isDirty(path)).toBe(false);
});

test('a user who resumes issue 3 keeps the work on local branch 3', async () => {
  const { repo } = await clones();
  await git(repo.root, 'checkout', '-q', '-b', '3');
  const kept = await commit(repo.root, 'kept.txt');
  await git(repo.root, 'checkout', '-q', 'main');
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  expect(await revision(path)).toBe(kept);
});

test('a user whose repository has a tag 3 on the base resumes issue 3 and gets the unpushed commit of local branch 3 in the worktree', async () => {
  const { repo } = await clones();
  await git(repo.root, 'tag', '3', 'main');
  await git(repo.root, 'checkout', '-q', '-b', '3');
  const unpushed = await commit(repo.root, 'unpushed.txt');
  await git(repo.root, 'checkout', '-q', 'main');
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  expect(await revision(path)).toBe(unpushed);
});

test('a user who resumes issue 3 whose local branch has no work of its own gets the current base', async () => {
  const { repo, other } = await clones();
  await git(repo.root, 'branch', '3', 'main');
  await commit(other, 'b.txt');
  await git(other, 'push', '-q', 'origin', 'main');
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  expect(await revision(path)).toBe(await git(repo.root, 'rev-parse', 'origin/main'));
  expect(await git(path, 'branch', '--show-current')).toBe('3');
});

test('a user who starts issue 3 gets branch 3 in .worktrees/next-issue-3 under the repository root', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, branchName(3), 'main', 'origin', true);
  expect(path).toBe(join(repo.root, '.worktrees', 'next-issue-3'));
  expect(await git(path, 'branch', '--show-current')).toBe('3');
});

test('a user with a Claude Code worktree at .claude/worktrees/3 keeps it and its edits when issue 3 starts', async () => {
  const { repo } = await clones();
  const mine = join(repo.root, '.claude', 'worktrees', '3');
  await git(repo.root, 'worktree', 'add', '-q', '-b', 'worktree-3', mine, 'origin/main');
  await writeFile(join(mine, 'a.txt'), 'edited\n');
  await writeFile(join(mine, 'untracked.txt'), 'untracked\n');
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', true);
  expect(path).toBe(join(repo.root, '.worktrees', 'next-issue-3'));
  expect(await git(mine, 'branch', '--show-current')).toBe('worktree-3');
  expect(await readFile(join(mine, 'a.txt'), 'utf8')).toBe('edited\n');
  expect(await readFile(join(mine, 'untracked.txt'), 'utf8')).toBe('untracked\n');
});

test('a user whose Claude Code worktree at .claude/worktrees/3 holds branch 3 keeps it when issue 3 resumes', async () => {
  const { repo } = await clones();
  const mine = join(repo.root, '.claude', 'worktrees', '3');
  await git(repo.root, 'worktree', 'add', '-q', '-b', '3', mine, 'origin/main');
  const kept = await commit(mine, 'kept.txt');
  await expect(addWorktree(repo, 3, '3', 'main', 'origin', false)).rejects.toThrow(
    new RegExp(`worktree at ${await realpath(mine)} has branch 3 checked out`),
  );
  expect(await revision(mine)).toBe(kept);
  expect(await findWorktree(repo, 3, '3')).toBe(undefined);
  expect(existsSync(join(repo.root, '.worktrees', 'next-issue-3'))).toBe(false);
});

test('a user whose issue 3 branch is still in an old .claude/worktrees/next-issue-3 gets the resume refused with a message that names that worktree, and keeps its commits', async () => {
  const { repo } = await clones();
  const old = join(repo.root, '.claude', 'worktrees', 'next-issue-3');
  await git(repo.root, 'worktree', 'add', '-q', '-b', '3', old, 'origin/main');
  const kept = await commit(old, 'kept.txt');
  await expect(addWorktree(repo, 3, '3', 'main', 'origin', false)).rejects.toThrow(
    new RegExp(`worktree at ${await realpath(old)} has branch 3 checked out`),
  );
  expect(await revision(old)).toBe(kept);
});

test('a user who resumes issue 3 on a saved branch gets that branch in the worktree', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, 'issue-3', 'main', 'origin', false);
  expect(await git(path, 'branch', '--show-current')).toBe('issue-3');
});

test('a user who resumes issue 3 on a saved branch issue-3 twice gets the same worktree, and it is removed when the issue ends', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, 'issue-3', 'main', 'origin', false);
  const { path: resumed } = await addWorktree(repo, 3, 'issue-3', 'main', 'origin', false);
  expect(await realpath(resumed)).toBe(await realpath(path));
  const found = await findWorktree(repo, 3, 'issue-3');
  expect(await realpath(found!)).toBe(await realpath(path));
  expect(await removeWorktree(repo, found!)).toBe(true);
  expect(existsSync(path)).toBe(false);
});

test('a user whose worktree at ../tool-issue-3 holds the saved branch keeps it when issue 3 resumes', async () => {
  const { repo } = await clones();
  const mine = join(repo.root, '..', 'tool-issue-3');
  await git(repo.root, 'worktree', 'add', '-q', '-b', 'issue-3', mine, 'origin/main');
  await expect(addWorktree(repo, 3, 'issue-3', 'main', 'origin', false)).rejects.toThrow(
    new RegExp(`worktree at ${await realpath(mine)} has branch issue-3 checked out`),
  );
  expect(await git(mine, 'branch', '--show-current')).toBe('issue-3');
  expect(await findWorktree(repo, 3, 'issue-3')).toBe(undefined);
});

for (const folder of [join('.worktrees', 'fix'), join('.claude', 'worktrees', 'next-issue-5')]) {
  test(`a user whose worktree at ${folder} holds branch 3 keeps it when issue 3 resumes`, async () => {
    const { repo } = await clones();
    const mine = join(repo.root, folder);
    await git(repo.root, 'worktree', 'add', '-q', '-b', '3', mine, 'origin/main');
    await expect(addWorktree(repo, 3, '3', 'main', 'origin', false)).rejects.toThrow(
      new RegExp(`worktree at ${await realpath(mine)} has branch 3 checked out`),
    );
    expect(await git(mine, 'branch', '--show-current')).toBe('3');
    expect(await findWorktree(repo, 3, '3')).toBe(undefined);
  });
}

test('a user who resumes issue 3 while .worktrees/next-issue-3 is left detached gets branch 3 back in it', async () => {
  const { repo } = await clones();
  const { path: first } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  await git(first, 'config', 'user.name', 't');
  await git(first, 'config', 'user.email', 't@t');
  const kept = await commit(first, 'kept.txt');
  await git(first, 'checkout', '-q', '--detach', 'origin/main');
  await writeFile(join(first, 'stray.txt'), 'x\n');
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  expect(path).toBe(first);
  expect(await git(path, 'branch', '--show-current')).toBe('3');
  expect(await revision(path)).toBe(kept);
  const aside = await git(
    repo.root,
    'branch',
    '--list',
    '3-detached-*',
    '--format=%(refname:short)',
  );
  expect(aside).toMatch(/^3-detached-[0-9a-f]{7}$/);
  expect(await git(repo.root, 'show', `${aside}:stray.txt`)).toBe('x');
});

for (const collision of [false, true]) {
  test(`a user who resumes a detached issue worktree ${collision ? 'gets a refusal and keeps' : 'gets the issue branch back and keeps'} ignored local settings`, async () => {
    const { repo } = await clones();
    const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
    if (collision) {
      await commit(path, 'settings.json');
    }
    await git(path, 'checkout', '--detach', 'origin/main');
    await appendFile(join(repo.root, '.git', 'info', 'exclude'), '\nsettings.json\n');
    const settingsPath = join(path, 'settings.json');
    const settings = '{"port": 8080}\n';
    await writeFile(settingsPath, settings);
    await git(path, 'check-ignore', 'settings.json');

    if (collision) {
      await expect(addWorktree(repo, 3, '3', 'main', 'origin', false)).rejects.toThrow(
        /settings\.json/,
      );
      expect(await git(path, 'branch', '--show-current')).toBe('');
    } else {
      await addWorktree(repo, 3, '3', 'main', 'origin', false);
      expect(await git(path, 'branch', '--show-current')).toBe('3');
    }
    expect(await readFile(settingsPath, 'utf8')).toBe(settings);
  });
}

test('a user whose .worktrees/next-issue-7 is a separate repository gets a refusal that names the path and leaves that repository untouched', async () => {
  const { repo } = await clones();
  const path = join(repo.root, '.worktrees', 'next-issue-7');
  await mkdir(path, { recursive: true });
  await git(path, 'init', '-q', '-b', 'main');
  await git(path, 'config', 'user.name', 't');
  await git(path, 'config', 'user.email', 't@t');
  await writeFile(join(path, 'tracked.txt'), 'one\n');
  await git(path, 'add', '.');
  await git(path, 'commit', '-q', '-m', 'initial');
  await writeFile(join(path, 'tracked.txt'), 'two\n');
  await writeFile(join(path, 'draft.txt'), 'draft\n');
  const snapshot = async () => [
    await git(path, 'rev-parse', 'HEAD'),
    await git(path, 'branch', '--show-current'),
    await git(path, 'for-each-ref'),
    await git(path, 'ls-files', '--stage'),
    await git(path, 'status', '--porcelain'),
    await readFile(join(path, 'tracked.txt'), 'utf8'),
    await readFile(join(path, 'draft.txt'), 'utf8'),
  ];
  const before = await snapshot();
  await expect(addWorktree(repo, 7, '7', 'main', 'origin', false)).rejects.toThrow(
    expect.toSatisfy((error: Error) => error.message.includes(path)),
  );
  expect(await snapshot()).toStrictEqual(before);
});

test('a user who resumes issue 3 while .worktrees/next-issue-3 holds a commit on a detached HEAD keeps that commit on a 3-detached branch', async () => {
  const { repo } = await clones();
  const { path: first } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  await git(first, 'config', 'user.name', 't');
  await git(first, 'config', 'user.email', 't@t');
  await git(first, 'checkout', '-q', '--detach', 'origin/main');
  const detached = await commit(first, 'detached.txt');
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  expect(await git(path, 'branch', '--show-current')).toBe('3');
  const aside = await git(
    repo.root,
    'branch',
    '--list',
    '3-detached-*',
    '--format=%(refname:short)',
  );
  expect(aside).toBe(`3-detached-${detached.slice(0, 7)}`);
  expect(await git(repo.root, 'rev-parse', aside)).toBe(detached);
});

test('a user who resumes issue 3 while .worktrees/next-issue-3 is left clean on a detached HEAD that origin/main holds gets no 3-detached branch', async () => {
  const { repo } = await clones();
  const { path: first } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  await git(first, 'checkout', '-q', '--detach', 'origin/main');
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  expect(await git(path, 'branch', '--show-current')).toBe('3');
  expect(await git(repo.root, 'branch', '--list', '3-detached-*')).toBe('');
});

test('a user who resumes issue 3 while .worktrees/next-issue-3 is left on another branch keeps its edits on a 3-detached branch', async () => {
  const { repo } = await clones();
  const { path: first } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  await git(first, 'config', 'user.name', 't');
  await git(first, 'config', 'user.email', 't@t');
  const kept = await commit(first, 'kept.txt');
  await git(first, 'checkout', '-q', '-b', 'scratch', 'origin/main');
  const scratch = await revision(first);
  await writeFile(join(first, 'a.txt'), 'edited\n');
  await writeFile(join(first, 'stray.txt'), 'x\n');
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  expect(path).toBe(first);
  expect(await git(path, 'branch', '--show-current')).toBe('3');
  expect(await revision(path)).toBe(kept);
  const aside = await git(
    repo.root,
    'branch',
    '--list',
    '3-detached-*',
    '--format=%(refname:short)',
  );
  expect(aside).toMatch(/^3-detached-[0-9a-f]{7}$/);
  expect(await git(repo.root, 'show', `${aside}:a.txt`)).toBe('edited');
  expect(await git(repo.root, 'show', `${aside}:stray.txt`)).toBe('x');
  expect(await git(repo.root, 'rev-parse', 'scratch')).toBe(scratch);
});

test('a user who resumes issue 3 with a saved squash while .worktrees/next-issue-3 is on another branch keeps that branch and its edits on a 3-detached branch', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  await git(path, 'config', 'user.name', 't');
  await git(path, 'config', 'user.email', 't@t');
  const squash = await commit(path, 'squash.txt');
  await git(path, 'checkout', '-q', '-b', 'mine', 'origin/main');
  const mine = await commit(path, 'mine.txt');
  await writeFile(join(path, 'a.txt'), 'edited\n');
  await writeFile(join(path, 'stray.txt'), 'x\n');
  await restoreSquashWorktree(repo, 3, '3', squash);
  expect(await git(path, 'branch', '--show-current')).toBe('3');
  expect(await revision(path)).toBe(squash);
  expect(await git(repo.root, 'rev-parse', 'mine')).toBe(mine);
  const aside = await git(
    repo.root,
    'branch',
    '--list',
    '3-detached-*',
    '--format=%(refname:short)',
  );
  expect(aside).toMatch(/^3-detached-[0-9a-f]{7}$/);
  expect(await git(repo.root, 'show', `${aside}:a.txt`)).toBe('edited');
  expect(await git(repo.root, 'show', `${aside}:stray.txt`)).toBe('x');
});

test('a user who resumes issue 3 from the detached HEAD of a stopped testChanged run gets branch 3 at the saved squash and loses the check leftovers', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  const squash = await commit(path, 'squash.txt');
  await git(path, 'checkout', '-q', '--detach', 'origin/main');
  await writeFile(join(path, 'a.txt'), 'edited\n');
  await writeFile(join(path, 'stray.txt'), 'x\n');
  await restoreSquashWorktree(repo, 3, '3', squash);
  expect(await git(path, 'branch', '--show-current')).toBe('3');
  expect(await revision(path)).toBe(squash);
  expect(await readFile(join(path, 'a.txt'), 'utf8')).toBe('a.txt\n');
  expect(existsSync(join(path, 'stray.txt'))).toBe(false);
  expect(await git(repo.root, 'branch', '--list', '3-detached-*')).toBe('');
});

test('a user who resumes issue 3 while .worktrees/next-issue-3 is left mid-merge on another branch keeps its edits on a 3-detached branch', async () => {
  const { repo } = await clones();
  const { path: first } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  await git(first, 'config', 'user.name', 't');
  await git(first, 'config', 'user.email', 't@t');
  const kept = await commit(first, 'kept.txt');
  await git(first, 'checkout', '-q', '-b', 'theirs', 'origin/main');
  await writeFile(join(first, 'a.txt'), 'theirs\n');
  await git(first, 'commit', '-q', '-am', 'theirs');
  await git(first, 'checkout', '-q', '-b', 'scratch', 'origin/main');
  await writeFile(join(first, 'a.txt'), 'ours\n');
  await git(first, 'commit', '-q', '-am', 'ours');
  const scratch = await revision(first);
  await git(first, 'merge', '-q', 'theirs').catch(() => '');
  await writeFile(join(first, 'stray.txt'), 'x\n');
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  expect(await git(path, 'branch', '--show-current')).toBe('3');
  expect(await revision(path)).toBe(kept);
  const aside = await git(
    repo.root,
    'branch',
    '--list',
    '3-detached-*',
    '--format=%(refname:short)',
  );
  expect(aside).toMatch(/^3-detached-[0-9a-f]{7}$/);
  expect(await git(repo.root, 'show', `${aside}:a.txt`)).toMatch(/ours/);
  expect(await git(repo.root, 'show', `${aside}:stray.txt`)).toBe('x');
  expect(await git(repo.root, 'rev-parse', 'scratch')).toBe(scratch);
});

test('a user who resumes issue 3 while the hunt worktree holds branch 3 gets the work in .worktrees/next-issue-3', async () => {
  const { repo } = await clones();
  const { path: hunt } = await huntWorktree(repo, 'main', 'origin');
  await git(hunt, 'checkout', '-q', '-b', '3');
  const kept = await commit(hunt, 'kept.txt');
  expect(await findWorktree(repo, 3, '3')).toBe(undefined);
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  expect(path).toBe(join(repo.root, '.worktrees', 'next-issue-3'));
  expect(await git(path, 'branch', '--show-current')).toBe('3');
  expect(await revision(path)).toBe(kept);
  expect(await git(hunt, 'branch', '--show-current')).toBe('');
});

test('a user whose main worktree holds branch 3 with changes keeps them when issue 3 starts', async () => {
  const { repo } = await clones();
  await git(repo.root, 'checkout', '-q', '-b', '3');
  const head = await commit(repo.root, 'mine.txt');
  await writeFile(join(repo.root, 'mine.txt'), 'edited\n');
  await writeFile(join(repo.root, 'untracked.txt'), 'untracked\n');
  await expect(addWorktree(repo, 3, '3', 'main', 'origin', true)).rejects.toThrow(/main worktree/);
  expect(await git(repo.root, 'branch', '--show-current')).toBe('3');
  expect(await revision(repo.root)).toBe(head);
  expect(await readFile(join(repo.root, 'mine.txt'), 'utf8')).toBe('edited\n');
  expect(existsSync(join(repo.root, 'untracked.txt'))).toBe(true);
  expect(existsSync(join(repo.root, '.worktrees', 'next-issue-3'))).toBe(false);
});

test('a user whose main worktree holds branch 3 never gets it as the worktree of a resumed issue 3', async () => {
  const { repo } = await clones();
  await git(repo.root, 'checkout', '-q', '-b', '3');
  await writeFile(join(repo.root, 'untracked.txt'), 'untracked\n');
  await expect(addWorktree(repo, 3, '3', 'main', 'origin', false)).rejects.toThrow(/main worktree/);
  expect(await git(repo.root, 'branch', '--show-current')).toBe('3');
  expect(existsSync(join(repo.root, 'untracked.txt'))).toBe(true);
});

test('a user whose issue ends while the main worktree holds its branch keeps the main worktree', async () => {
  const { repo } = await clones();
  await git(repo.root, 'checkout', '-q', '-b', '3');
  expect(await findWorktree(repo, 3, '3')).toBe(undefined);
});

test('a user whose issue ends gets the worktree that holds its branch removed', async () => {
  const { repo } = await clones();
  const old = join(repo.root, '.worktrees', 'next-issue-3');
  await git(repo.root, 'worktree', 'add', '-q', '-b', '3', old, 'origin/main');
  const path = await findWorktree(repo, 3, '3');
  expect(path).not.toBe(undefined);
  expect(await removeWorktree(repo, path!)).toBe(true);
  expect(existsSync(old)).toBe(false);
  expect(await findWorktree(repo, 3, '3')).toBe(undefined);
});

test('the worker leases the branch push against the commit it fast-forwarded to, not one a later fetch moves the remote to', async () => {
  const { repo, other } = await clones();
  await git(repo.root, 'branch', '3', 'main');
  await git(other, 'checkout', '-q', '-b', '3');
  const first = await commit(other, 'first.txt');
  await git(other, 'push', '-q', 'origin', '3');
  const second = await commit(other, 'second.txt');
  const hooks = join(repo.root, '.git', 'hooks');
  await mkdir(hooks, { recursive: true });
  await writeFile(
    join(hooks, 'post-merge'),
    `#!/bin/sh\nunset GIT_DIR GIT_WORK_TREE\ngit -C "${other}" push -q origin 3\ngit -C "${repo.root}" fetch -q origin\n`,
  );
  await chmod(join(hooks, 'post-merge'), 0o755);
  const { path, remoteHead } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  expect(remoteHead).toBe(first);
  const pushed = await pushBranch(path, 'origin', '3', remoteHead);
  expect(pushed.pushed).toBe(false);
  expect(await git(repo.root, 'rev-parse', 'origin/3')).toBe(second);
});

test('the worker reports a base that it cannot fast-forward for the worktree', async () => {
  const { repo, other } = await clones();
  await commit(repo.root, 'local.txt');
  await commit(other, 'remote.txt');
  await git(other, 'push', '-q', 'origin', 'main');
  const { path, baseUpdated } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  expect(baseUpdated).toBe(false);
  expect(await revision(path)).toBe(await git(repo.root, 'rev-parse', 'origin/main'));
});

test('a user whose change landed from a worktree gets the local base moved to the remote base', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  const landed = await commit(path, 'b.txt');
  await git(path, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  expect(await fastForwardBase(repo, 'main', 'origin')).toBe(true);
  expect(await git(repo.root, 'rev-parse', 'main')).toBe(landed);
});

test('a user whose local base holds its own commit keeps it after a change lands', async () => {
  const { repo, other } = await clones();
  const local = await commit(repo.root, 'local.txt');
  await commit(other, 'remote.txt');
  await git(other, 'push', '-q', 'origin', 'main');
  expect(await fastForwardBase(repo, 'main', 'origin')).toBe(false);
  expect(await git(repo.root, 'rev-parse', 'main')).toBe(local);
});

test('a user first claiming an issue updates its existing worktree without running post-checkout', async () => {
  const { repo, other } = await clones();
  const path = join(repo.root, '.worktrees', 'next-issue-3');
  await git(repo.root, 'worktree', 'add', '-b', '3', path, 'main');
  const remote = await commit(other, 'new-base.txt');
  await git(other, 'push', '-q', 'origin', 'main');
  const hook = join(repo.root, '.git', 'hooks', 'post-checkout');
  const marker = join(path, 'hook-ran');
  await mkdir(join(repo.root, '.git', 'hooks'), { recursive: true });
  await writeFile(hook, '#!/bin/sh\ntouch hook-ran\nexit 1\n', { mode: 0o755 });

  await addWorktree(repo, 3, '3', 'main', 'origin', true);

  expect(await revision(path)).toBe(remote);
  expect(existsSync(marker)).toBe(false);
});

test('a user first claiming an issue keeps ignored settings in its existing worktree and sees why it cannot update', async () => {
  const { repo, other } = await clones();
  const path = join(repo.root, '.worktrees', 'next-issue-3');
  await git(repo.root, 'worktree', 'add', '-b', '3', path, 'main');
  const local = await revision(path);
  const name = 'settings.json';
  const settings = '{"port": 8080}\n';
  const file = join(path, name);
  await appendFile(join(repo.root, '.git', 'info', 'exclude'), `\n${name}\n`);
  await writeFile(file, settings);
  await git(path, 'check-ignore', name);
  await writeFile(join(other, name), '{"port": 3000}\n');
  await git(other, 'add', name);
  await git(other, 'commit', '-q', '-m', 'Add default settings');
  await git(other, 'push', '-q', 'origin', 'main');

  try {
    await expect(addWorktree(repo, 3, '3', 'main', 'origin', true)).rejects.toThrow(
      /would be overwritten by checkout:[\s\S]*settings\.json/,
    );
  } finally {
    expect(await readFile(file, 'utf8')).toBe(settings);
  }
  expect(await revision(path)).toBe(local);
});

test('a user keeps their ignored local settings when starting an issue after the remote base adds that file', async () => {
  const { repo, other } = await clones();
  const local = await revision(repo.root);
  const name = 'settings.json';
  const settings = '{"port": 8080}\n';
  const file = join(repo.root, name);
  await appendFile(join(repo.root, '.git', 'info', 'exclude'), `\n${name}\n`);
  await writeFile(file, settings);
  await git(repo.root, 'check-ignore', name);
  await writeFile(join(other, name), '{"port": 3000}\n');
  await git(other, 'add', name);
  await git(other, 'commit', '-q', '-m', 'Add default settings');
  const remote = await revision(other);
  await git(other, 'push', '-q', 'origin', 'main');

  const { path, baseUpdated } = await addWorktree(repo, 3, '3', 'main', 'origin', true);

  expect(await readFile(file, 'utf8')).toBe(settings);
  expect(await revision(repo.root)).toBe(local);
  expect(baseUpdated).toBe(false);
  expect(await revision(path)).toBe(remote);
});
