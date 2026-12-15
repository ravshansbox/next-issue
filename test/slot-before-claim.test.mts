import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { runIssues } from '../src/worker/loop.mts';
import { issue, report } from './loop-harness.mts';

function gate(): { promise: Promise<void>; open: () => void } {
  let open = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

test('a user with concurrency 1 whose landed issue needs its slot back while the next claim checks for an upgrade never has two issues run at once', async () => {
  let active = 0;
  let most = 0;
  let checks = 0;
  const checkingSecond = gate();
  const checkDone = gate();
  const fake = {
    issues: async () => [issue(1), issue(2)],
    stop: () => false,
    concurrency: 1,
    beforeClaim: async () => {
      checks += 1;
      if (checks === 2) {
        checkingSecond.open();
        await checkDone.promise;
      }
    },
    process: async (
      target: { number: number },
      slot?: { free: () => void; take: () => Promise<boolean> },
    ) => {
      active += 1;
      most = Math.max(most, active);
      if (target.number === 1) {
        slot!.free();
        await checkingSecond.promise;
        await slot!.take();
        checkDone.open();
        await delay(50);
      } else {
        await delay(50);
      }
      active -= 1;
      return report(target.number, 'done');
    },
  };
  const result = await runIssues(fake);
  assert.equal(result.error, undefined);
  assert.deepEqual(
    result.reports.map((entry) => entry.issue),
    [1, 2],
  );
  assert.equal(most, 1);
});
