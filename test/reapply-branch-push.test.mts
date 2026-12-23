import { expect, test } from 'vitest';
import { deleteRemoteBranch } from '../src/shared/git.mts';
import { pushBranch } from '../src/worker/git-land.mts';
import { clones, commit, git } from './clones.mts';
import { harness, ISSUE } from './harness.mts';
import { landedNames, useGit } from './real-git.mts';

test('a person who adds a commit to branch 7 after a revert hand-over sees it land when the issue resumes', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const first = await harness(t, {
    root: repo.root,
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
  });
  useGit(first, async () => undefined);
  Object.assign(first.context.ports, { deleteRemoteBranch, pushBranch });
  const report = await first.run();
  expect(report.outcome).toBe('needs-human');
  await git(other, 'fetch', '-q', 'origin');
  await git(other, 'checkout', '-q', '-B', '7', 'origin/7');
  await commit(other, 'person.txt');
  await git(other, 'push', '-q', 'origin', '7');
  const resumed = await harness(t, {
    root: repo.root,
    saved: await first.state(),
    issue: { ...ISSUE, labels: [] },
  });
  useGit(resumed, async () => undefined);
  Object.assign(resumed.context.ports, { deleteRemoteBranch, pushBranch });
  const done = await resumed.run();
  expect(done.outcome).toBe('done');
  expect((await landedNames(other)).includes('person.txt')).toBeTruthy();
});
