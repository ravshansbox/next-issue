import { appendFile, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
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
  expect(await remoteMain(other), `Worker reported ${report.outcome} and changed main`).toBe(base);
  expect(target.closed).toStrictEqual([]);
  expect(target.labels.at(-1)?.label).toBe('status:needs-human');
  expect(target.comments.at(-1) ?? '').toMatch(/overwritten by merge:[\s\S]*settings\.json/);
  expect(await readFile(settings, 'utf8')).toBe('local settings\n');
  expect(await git(worktree, 'rev-parse', 'HEAD')).toBe(branchHead);
  expect(await git(other, 'ls-remote', 'origin', 'refs/heads/7')).toBe(`${updated}\trefs/heads/7`);

  await rename(settings, join(repo.root, 'settings.json'));
  const retry = await harness(t, { root: repo.root, issue });
  useGit(retry, async () => undefined);
  Object.assign(retry.context.ports, { pushBranch: PORTS.pushBranch });
  expect((await retry.run()).outcome).toBe('done');
  expect((await landedFiles(other))['settings.json']).toBe('settings.json');
});
