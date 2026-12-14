import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pushBranch } from '../src/worker/git-land.mts';
import { clones, git } from './clones.mts';
import { changes, harness } from './harness.mts';
import { useGit } from './real-git.mts';

test('a worker that resumes an issue after its remote branch was deleted backs up its later commits without a refused push', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const first = await harness(t, {
    root: repo.root,
    stopNowDuring: 'fixer',
    verdicts: [changes('The count is wrong.')],
  });
  useGit(first, async () => undefined);
  Object.assign(first.context.ports, { pushBranch });
  assert.equal((await first.run()).outcome, 'stopped');
  await git(other, 'push', '-q', 'origin', '--delete', '7');
  const resumed = await harness(t, { root: repo.root, saved: await first.state() });
  useGit(resumed, async () => undefined);
  Object.assign(resumed.context.ports, { pushBranch });
  assert.equal((await resumed.run()).outcome, 'done');
  assert.deepEqual(
    resumed.events.filter((record) => record.kind === 'branch.push-fail'),
    [],
  );
});
