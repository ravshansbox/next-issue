import assert from 'node:assert/strict';
import { appendFile, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { newState } from '../src/shared/state.mts';
import { PORTS } from '../src/worker/ports.mts';
import { clones, commit, git } from './clones.mts';
import { harness, ISSUE } from './harness.mts';
import { landedFiles, remoteMain, useGit } from './real-git.mts';

test('a maintainer resuming a hand-over with a blocked branch update keeps the issue open and main unchanged, then lands the correction after moving the file', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const base = await git(other, 'rev-parse', 'HEAD');
  const worktree = join(repo.root, '.worktrees', 'next-issue-7');
  await git(repo.root, 'worktree', 'add', '-b', '7', worktree);
  const branchHead = await commit(worktree, 'original.txt');
  await git(worktree, 'push', 'origin', '7');
  const settings = join(worktree, 'settings.json');
  await appendFile(join(repo.root, '.git', 'info', 'exclude'), '\nsettings.json\n');
  await writeFile(settings, 'local settings\n');
  await git(other, 'fetch', 'origin', '7');
  await git(other, 'checkout', '--detach', 'FETCH_HEAD');
  const updated = await commit(other, 'settings.json');
  await git(other, 'push', 'origin', 'HEAD:refs/heads/7');

  const issue = { ...ISSUE, labels: [] };
  const target = await harness(t, {
    root: repo.root,
    issue,
    saved: { ...newState(7, '7'), phase: 'review', handedOver: true, branchHead },
  });
  useGit(target, async () => undefined);
  Object.assign(target.context.ports, { pushBranch: PORTS.pushBranch });

  const report = await target.run();
  assert.equal(await remoteMain(other), base, `Worker reported ${report.outcome} and changed main`);
  assert.deepEqual(target.closed, []);
  assert.equal(target.labels.at(-1)?.label, 'status:needs-human');
  assert.match(target.comments.at(-1) ?? '', /overwritten by merge:[\s\S]*settings\.json/);
  assert.equal(await readFile(settings, 'utf8'), 'local settings\n');
  assert.equal(await git(worktree, 'rev-parse', 'HEAD'), branchHead);
  assert.equal(await git(other, 'ls-remote', 'origin', 'refs/heads/7'), `${updated}\trefs/heads/7`);

  await rename(settings, join(repo.root, 'settings.json'));
  const retry = await harness(t, { root: repo.root, issue });
  useGit(retry, async () => undefined);
  Object.assign(retry.context.ports, { pushBranch: PORTS.pushBranch });
  assert.equal((await retry.run()).outcome, 'done');
  assert.equal((await landedFiles(other))['settings.json'], 'settings.json');
});
