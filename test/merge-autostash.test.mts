import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { addWorktree, BranchFastForwardError, fastForwardBase } from '../src/shared/worktree.mts';
import { clones, commit, git } from './clones.mts';

async function autoStashClones() {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  await git(repo.root, 'config', 'merge.autoStash', 'true');
  return { repo, other };
}

async function pushChangeToA(other: string, branch: string): Promise<string> {
  await writeFile(join(other, 'a.txt'), 'landed\n');
  await git(other, 'commit', '-qam', 'landed change');
  await git(other, 'push', '-q', 'origin', branch);
  return git(other, 'rev-parse', 'HEAD');
}

async function shareSecondFile(root: string, other: string): Promise<string> {
  const head = await commit(root, 'b.txt');
  await git(root, 'push', '-q', 'origin', 'main');
  await git(other, 'pull', '-q', '--ff-only', 'origin', 'main');
  return head;
}

async function snapshot(cwd: string) {
  return {
    head: await git(cwd, 'rev-parse', 'HEAD'),
    edit: await readFile(join(cwd, 'a.txt'), 'utf8'),
    staged: await git(cwd, 'diff', '--cached', '--name-only'),
    stashes: await git(cwd, 'stash', 'list'),
  };
}

test('a user with merge.autoStash on keeps their unsaved and staged edits in the main worktree when a landed change touches the same file', async () => {
  const { repo, other } = await autoStashClones();
  const local = await shareSecondFile(repo.root, other);
  await pushChangeToA(other, 'main');
  await writeFile(join(repo.root, 'a.txt'), 'my edit\n');
  await writeFile(join(repo.root, 'b.txt'), 'my staged edit\n');
  await git(repo.root, 'add', 'b.txt');

  const updated = await fastForwardBase(repo, 'main', 'origin');

  expect({ updated, ...(await snapshot(repo.root)) }).toStrictEqual({
    updated: false,
    head: local,
    edit: 'my edit\n',
    staged: 'b.txt',
    stashes: '',
  });
});

test('a user with merge.autoStash on gets the landed change on their base branch when their staged edits touch another file', async () => {
  const { repo, other } = await autoStashClones();
  await shareSecondFile(repo.root, other);
  const landed = await pushChangeToA(other, 'main');
  await writeFile(join(repo.root, 'b.txt'), 'my staged edit\n');
  await git(repo.root, 'add', 'b.txt');

  const updated = await fastForwardBase(repo, 'main', 'origin');

  expect({ updated, ...(await snapshot(repo.root)) }).toStrictEqual({
    updated: true,
    head: landed,
    edit: 'landed\n',
    staged: 'b.txt',
    stashes: '',
  });
});

test('a user with merge.autoStash on keeps their uncommitted edits in a resumed issue worktree when the pushed branch touches the same file', async () => {
  const { repo, other } = await autoStashClones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  const local = await git(path, 'rev-parse', 'HEAD');
  await git(other, 'checkout', '-q', '-b', '3');
  await pushChangeToA(other, '3');
  await writeFile(join(path, 'a.txt'), 'my edit\n');

  await expect(addWorktree(repo, 3, '3', 'main', 'origin', false)).rejects.toBeInstanceOf(
    BranchFastForwardError,
  );

  expect(await snapshot(path)).toStrictEqual({
    head: local,
    edit: 'my edit\n',
    staged: '',
    stashes: '',
  });
});
