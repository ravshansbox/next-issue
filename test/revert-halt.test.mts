import { expect, test } from 'vitest';
import { harness, ISSUE } from './harness.mts';

test('a user whose revert of a failed change cannot be pushed gets the halt kept in the state so the next run lands no other issue', async (t) => {
  const first = await harness(t, {
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
    revertFails: true,
  });
  const report = await first.run();
  expect(report.halt).toBe(undefined);
  expect((await first.state())?.halted).toBe(true);
  const other = await harness(t, { root: first.context.repo.root, issue: { ...ISSUE, number: 5 } });
  const blocked = await other.run();
  expect(blocked.outcome).toBe('stopped');
  expect(blocked.reason).toBe('base unchecked');
  expect(other.landed).toStrictEqual([]);
});
