import assert from 'node:assert/strict';
import { test } from 'node:test';
import { harness, ISSUE } from './harness.mts';

test('a user whose revert of a failed change cannot be pushed gets the halt kept in the state so the next run lands no other issue', async (t) => {
  const first = await harness(t, {
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
    revertFails: true,
  });
  const report = await first.run();
  assert.equal(report.halt, true);
  assert.equal((await first.state())?.halted, true);
  const other = await harness(t, { root: first.context.repo.root, issue: { ...ISSUE, number: 5 } });
  const blocked = await other.run();
  assert.equal(blocked.outcome, 'stopped');
  assert.equal(blocked.reason, 'base unchecked');
  assert.deepEqual(other.landed, []);
});
