import assert from 'node:assert/strict';
import { test } from 'node:test';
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
