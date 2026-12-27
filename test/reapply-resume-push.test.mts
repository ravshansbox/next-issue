import { expect, test } from 'vitest';
import { BranchConflict } from '../src/worker/git-land.mts';
import { harness, ISSUE } from './harness.mts';

test('a user whose run stops during a revert gets the reapply commit pushed to the issue branch when the run resumes', async (t) => {
  const first = await harness(t, {
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
    revertLandsAndStops: true,
  });
  expect((await first.run()).outcome).toBe('stopped');
  const saved = await first.state();
  const resumed = await harness(t, {
    saved,
    issue: { ...ISSUE, labels: [] },
    config: { maxCiFixes: 0 },
  });
  resumed.context.ports.isOnBase = async (_worktree, _base, _remote, sha) =>
    sha === saved?.reverting;
  resumed.context.ports.reapplyRevert = async () => true;
  const report = await resumed.run();
  expect(report.reason).toBe('revert stopped');
  expect(resumed.pushed).not.toStrictEqual([]);
  expect(resumed.pushed.at(-1)?.branch).toBe('7');
  expect((await resumed.state())?.branchHead).toBe(resumed.head());
});

test('a user whose issue branch conflicts with the reapply of a revert gets the confirmed revert and the branch conflict named in the hand-over, with no halt saved', async (t) => {
  const first = await harness(t, {
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
    reapplyConflicts: true,
  });
  const report = await first.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('check budget');
  expect(report.halt).toBe(undefined);
  expect(first.reverts.length).toBe(1);
  const comment = first.comments.at(-1)!;
  expect(comment).toMatch(
    /The harness reverted the change on main, but putting it back on branch 7 failed: the merge of the change back onto the branch conflicts in a\.txt\./,
  );
  expect(comment).toMatch(/The unlanded work stays on branch 7 for a person to recover\./);
  expect(comment).not.toMatch(/revert may be on/);
  expect(comment).not.toMatch(/no run lands another change/);
  const saved = await first.state();
  expect(saved?.halted).toBe(undefined);
  expect(saved?.reverting).toBe(undefined);
  expect(saved?.reverted).toBe(undefined);
  expect(saved?.landed).toBe(undefined);
  expect(saved?.phase).toBe('review');
});

test('a person whose issue branch conflicted with the reapply of a revert gets no repeated merge and no second revert on a resume, and the issue lands again', async (t) => {
  const first = await harness(t, {
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
    reapplyConflicts: true,
  });
  await first.run();
  const resumed = await harness(t, {
    saved: await first.state(),
    issue: { ...ISSUE, labels: [] },
  });
  resumed.context.ports.reapplyRevert = async () => {
    throw new Error('the failing merge ran again');
  };
  const done = await resumed.run();
  expect(done.outcome).toBe('done');
  expect(resumed.reverts).toStrictEqual([]);
  expect(resumed.reapplies).toStrictEqual([]);
});

test('a user whose run stops after the revert reached the base and whose branch then conflicts with the reapply gets one hand-over that names the conflict, and a later resume proceeds', async (t) => {
  const first = await harness(t, {
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
    reapplyStops: true,
  });
  expect((await first.run()).outcome).toBe('stopped');
  const saved = await first.state();
  expect(saved?.reverting).toBe(undefined);
  expect(saved?.reverted).not.toBe(undefined);
  const resumed = await harness(t, { saved, issue: { ...ISSUE, labels: [] } });
  resumed.context.ports.reapplyRevert = async () => {
    throw new BranchConflict(['a.txt']);
  };
  const report = await resumed.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('reapply conflict');
  expect(report.halt).toBe(undefined);
  expect(resumed.comments.at(-1)!).toMatch(
    /The harness reverted the change on main, but putting it back on branch 7 failed: the merge of the change back onto the branch conflicts in a\.txt\./,
  );
  expect((await resumed.state())?.halted).toBe(undefined);
  expect((await resumed.state())?.reverted).toBe(undefined);
  const third = await harness(t, {
    saved: await resumed.state(),
    issue: { ...ISSUE, labels: [] },
  });
  const done = await third.run();
  expect(done.outcome).toBe('done');
  expect(third.reverts).toStrictEqual([]);
});
