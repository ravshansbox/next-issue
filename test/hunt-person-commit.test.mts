import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pushBranch } from '../src/worker/git-land.mts';
import { clones, commit, git } from './clones.mts';
import { APPROVE, harness, ISSUE } from './harness.mts';
import { useGit } from './real-git.mts';

test('a person whose commit is on the issue branch after a hand-over keeps it when the landed checks fail and the change is reverted', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const first = await harness(t, {
    root: repo.root,
    verdicts: [APPROVE, APPROVE],
  });
  useGit(first, async () => undefined);
  Object.assign(first.context.ports, { pushBranch });
  first.context.ports.waitForCiChecks = async () => {
    throw new Error('gh: API rate limit exceeded');
  };
  assert.equal((await first.run()).reason, 'checks error');
  const saved = await first.state();
  await git(other, 'fetch', '-q', 'origin');
  await git(other, 'checkout', '-q', '-B', '7', 'origin/7');
  await commit(other, 'person.txt');
  await git(other, 'push', '-q', 'origin', '7');
  const resumed = await harness(t, {
    root: repo.root,
    saved,
    issue: { ...ISSUE, labels: [] },
    baseChecks: ['fail'],
    fixerText: 'unrelated: the failure is old',
  });
  useGit(resumed, async () => undefined);
  Object.assign(resumed.context.ports, { pushBranch });
  assert.equal((await resumed.run()).reason, 'unrelated failure');
  await git(other, 'fetch', '-q', '--prune', 'origin');
  await git(other, 'cat-file', '-e', 'origin/7:person.txt');
});
