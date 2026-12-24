import { expect, test } from 'vitest';
import { clones, commitNestedRepository, git } from './clones.mts';
import { harness } from './harness.mts';
import { useGit } from './real-git.mts';

test('a user whose base branch holds a nested repository committed without a .gitmodules entry gets the issue reviewed, landed and done', async (t) => {
  const { repo, other } = await clones();
  await commitNestedRepository(other);
  await git(other, 'push', '-q', 'origin', 'main');
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const target = await harness(t, { root: repo.root });
  useGit(target, async () => undefined);

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
});
