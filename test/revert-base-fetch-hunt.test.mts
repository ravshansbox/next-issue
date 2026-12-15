import assert from 'node:assert/strict';
import { test } from 'node:test';
import { harness, ISSUE } from './harness.mts';

test('a user whose revert lands on main while the local base fetch fails gets the halt saved and the next issue blocked', async (t) => {
  const first = await harness(t, {
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
    landedFetchFails: true,
  });
  const report = await first.run();
  assert.equal(report.halt, true);
  const state = await first.state();
  assert.equal(state?.halted, true);
  assert.match(
    first.comments.at(-1) ?? '',
    /revert may be on `main`, and its checks were not awaited/,
  );
  const other = await harness(t, { root: first.context.repo.root, issue: { ...ISSUE, number: 8 } });
  const blocked = await other.run();
  assert.equal(blocked.outcome, 'stopped');
  assert.equal(blocked.reason, 'base unchecked');
  assert.deepEqual(other.landed, []);
});
