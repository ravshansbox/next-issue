import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BranchConflict } from '../src/worker/git-land.mts';
import { harness, ISSUE } from './harness.mts';

test('a user whose run stops during a revert gets the reapply commit pushed to the issue branch when the run resumes', async (t) => {
  const first = await harness(t, {
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
    revertLandsAndStops: true,
  });
  assert.equal((await first.run()).outcome, 'stopped');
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
  assert.equal(report.reason, 'revert stopped');
  assert.notDeepEqual(resumed.pushed, []);
  assert.equal(resumed.pushed.at(-1)?.branch, '7');
  assert.equal((await resumed.state())?.branchHead, resumed.head());
});

test('a user whose issue branch conflicts with the reapply of a revert gets the confirmed revert and the branch conflict named in the hand-over, with no halt saved', async (t) => {
  const first = await harness(t, {
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
    reapplyConflicts: true,
  });
  const report = await first.run();
  assert.equal(report.outcome, 'needs-human');
  assert.equal(report.reason, 'check budget');
  assert.equal(report.halt, true);
  assert.equal(first.reverts.length, 1);
  const comment = first.comments.at(-1)!;
  assert.match(
    comment,
    /The harness reverted the change on main, but putting it back on branch 7 failed: the merge of the change back onto the branch conflicts in a\.txt\./,
  );
  assert.match(comment, /The unlanded work stays on branch 7 for a person to recover\./);
  assert.doesNotMatch(comment, /revert may be on/);
  assert.doesNotMatch(comment, /The run halts/);
  const saved = await first.state();
  assert.equal(saved?.halted, undefined);
  assert.equal(saved?.reverting, undefined);
  assert.equal(saved?.reverted, undefined);
  assert.equal(saved?.landed, undefined);
  assert.equal(saved?.phase, 'review');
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
  assert.equal(done.outcome, 'done');
  assert.deepEqual(resumed.reverts, []);
  assert.deepEqual(resumed.reapplies, []);
});

test('a user whose run stops after the revert reached the base and whose branch then conflicts with the reapply gets one hand-over that names the conflict, and a later resume proceeds', async (t) => {
  const first = await harness(t, {
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
    reapplyStops: true,
  });
  assert.equal((await first.run()).outcome, 'stopped');
  const saved = await first.state();
  assert.equal(saved?.reverting, undefined);
  assert.notEqual(saved?.reverted, undefined);
  const resumed = await harness(t, { saved, issue: { ...ISSUE, labels: [] } });
  resumed.context.ports.reapplyRevert = async () => {
    throw new BranchConflict(['a.txt']);
  };
  const report = await resumed.run();
  assert.equal(report.outcome, 'needs-human');
  assert.equal(report.reason, 'reapply conflict');
  assert.equal(report.halt, true);
  assert.match(
    resumed.comments.at(-1)!,
    /The harness reverted the change on main, but putting it back on branch 7 failed: the merge of the change back onto the branch conflicts in a\.txt\./,
  );
  assert.equal((await resumed.state())?.halted, undefined);
  assert.equal((await resumed.state())?.reverted, undefined);
  const third = await harness(t, {
    saved: await resumed.state(),
    issue: { ...ISSUE, labels: [] },
  });
  const done = await third.run();
  assert.equal(done.outcome, 'done');
  assert.deepEqual(third.reverts, []);
});
