import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { fetchBase } from '../src/shared/git.mts';
import { huntWorktree } from '../src/worker/hunt.mts';
import { clones, commit, git } from './clones.mts';
import { tempDir } from './temp-dir.mts';

test('a user who hunts again from a single-branch clone gets the updated default branch', async () => {
  const { repo, other } = await clones();
  const remote = await git(other, 'remote', 'get-url', 'origin');
  await git(other, 'push', '-q', 'origin', 'main:topic');
  const directory = await tempDir();
  const root = join(directory, 'topic');
  await git(directory, 'clone', '-q', '--single-branch', '--branch', 'topic', remote, root);
  const singleBranch = { ...repo, root };
  await fetchBase(root, 'main', 'origin');
  await huntWorktree(singleBranch, 'main', 'origin');

  const latest = await commit(other, 'new-main.txt');
  await git(other, 'push', '-q', 'origin', 'main');

  assert.equal((await huntWorktree(singleBranch, 'main', 'origin')).commit, latest);
  assert.equal(
    await git(root, 'config', '--get-all', 'remote.origin.fetch'),
    '+refs/heads/topic:refs/remotes/origin/topic',
  );
});
