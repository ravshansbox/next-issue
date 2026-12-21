import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { addWorktree } from '../src/shared/worktree.mts';
import { startMerge } from '../src/worker/git-merge.mts';
import { clones, commit, git } from './clones.mts';

test('a worker picking up a backed-up issue from a shallow clone can merge the newer base for landing', async () => {
  const { repo, other } = await clones();
  await git(other, 'checkout', '-qb', '3');
  const backedUp = await commit(other, 'issue.txt');
  await git(other, 'push', '-q', 'origin', '3');
  await git(other, 'checkout', '-q', 'main');
  await commit(other, 'base.txt');
  await git(other, 'push', '-q', 'origin', 'main');

  const root = join(repo.root, 'shallow');
  const remote = await git(other, 'remote', 'get-url', 'origin');
  await git(repo.root, 'clone', '-q', '--depth=1', pathToFileURL(remote).href, root);
  await git(root, 'config', 'user.name', 't');
  await git(root, 'config', 'user.email', 't@t');
  const { path } = await addWorktree({ ...repo, root }, 3, '3', 'main', 'origin', true);
  assert.equal(await git(path, 'rev-parse', 'HEAD'), backedUp);

  await startMerge(path, 'main', 'origin');
  assert.equal(await readFile(join(path, 'issue.txt'), 'utf8'), 'issue.txt\n');
  assert.equal(await readFile(join(path, 'base.txt'), 'utf8'), 'base.txt\n');
});
