import assert from 'node:assert/strict';
import { test } from 'node:test';
import { onOff } from '../src/worker/switch.mts';
import { watchIssues } from '../src/worker/watch.mts';

test('a user who lowers the hunt severity while a hunt runs gets the next hunter wait of 1 minute', async () => {
  const hunting = onOff(true);
  const waits: number[] = [];
  const stopWaiters: Array<() => void> = [];
  let hunts = 0;
  let done = false;
  const finish = (): void => {
    done = true;
    for (const resolve of stopWaiters.splice(0)) {
      resolve();
    }
  };
  await watchIssues({
    issues: async () => [],
    process: async () => {
      throw new Error('no issue should run');
    },
    stop: () => done,
    wait: async () => {
      if (done) {
        return false;
      }
      await new Promise<void>((resolve) => stopWaiters.push(resolve));
      return false;
    },
    passEnd: async () => undefined,
    unreadable: () => undefined,
    unavailable: () => undefined,
    agentCalls: () => 0,
    hunting,
    hunter: {
      cap: 1,
      ready: async () => [],
      hunt: async () => {
        hunts += 1;
        if (hunts === 2) {
          hunting.set(true, true);
        }
        if (hunts === 3) {
          finish();
        }
        return false;
      },
      wait: async (minutes) => {
        waits.push(minutes);
      },
    },
  });
  assert.equal(hunts, 3);
  assert.deepEqual(waits, [1, 1]);
});
