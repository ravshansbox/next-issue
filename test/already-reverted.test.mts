import { expect, test } from 'vitest';
import { clones, git } from './clones.mts';
import { BranchConflict } from '../src/worker/git-land.mts';
import { harness } from './harness.mts';
import { remoteMain, useGit } from './real-git.mts';

test('a user who reverts a landed change on the base by hand before its checks fail gets the issue handed over saying the change is already reverted, with no revert pushed', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const target = await harness(t, {
    root: repo.root,
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
  });
  useGit(target, async () => {});
  const { ports } = target.context;
  const waitForCiChecks = ports.waitForCiChecks;
  let revertedByHand = '';
  ports.waitForCiChecks = async (...args) => {
    if (revertedByHand !== '') {
      return waitForCiChecks(...args);
    }
    await git(other, 'pull', '-q', 'origin', 'main');
    await git(other, 'revert', '--no-edit', 'HEAD');
    await git(other, 'push', '-q', 'origin', 'main');
    revertedByHand = await remoteMain(other);
    return waitForCiChecks(...args);
  };
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.halt).toBe(undefined);
  expect(await remoteMain(other)).toBe(revertedByHand);
  const comment = target.comments.at(-1) ?? '';
  expect(comment).toMatch(
    /The change is already reverted on main, so the harness pushed no revert\./,
  );
  expect(comment).not.toMatch(/revert of the change on main failed/);
});

test('a user whose landed change is already reverted on the base and whose branch conflicts with the reapply gets the conflict named in the hand-over, with the change restored and no halt saved', async (t) => {
  const target = await harness(t, {
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
  });
  target.context.ports.revertOnBase = async () => {
    throw new BranchConflict(['a.txt']);
  };
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.halt).toBe(undefined);
  const comment = target.comments.at(-1) ?? '';
  expect(comment).toMatch(
    /The change is already reverted on main, but putting it back on branch 7 failed: the merge of the change back onto the branch conflicts in a\.txt\. The unlanded work stays on branch 7 for a person to recover\./,
  );
  expect(comment).not.toMatch(/landed commits stay on main/);
  expect(comment).not.toMatch(/no run lands another change/);
  const saved = await target.state();
  expect(saved?.halted).toBe(undefined);
  expect(saved?.reverting).toBe(undefined);
  expect(saved?.reverted).toBe(undefined);
  expect(saved?.landed).toBe(undefined);
  expect(saved?.phase).toBe('review');
});
