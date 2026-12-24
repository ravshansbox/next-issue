import { expect, test } from 'vitest';
import { minutesToMs } from '../src/shared/durations.mts';
import { type ChecksProbe, pollChecks } from '../src/worker/check-poll.mts';
import { fakeClock } from './fake-clock.mts';

const OPTIONS = {
  intervalSeconds: 60,
  graceMs: minutesToMs(1),
  timeoutMs: minutesToMs(60),
};

function sleepingComputer(sleepingPause: number) {
  const time = fakeClock();
  let pauses = 0;
  return {
    now: time.now,
    sleep: async (ms: number) => {
      pauses += 1;
      await time.sleep(pauses === sleepingPause ? minutesToMs(8 * 60) : ms);
    },
  };
}

test('a user whose computer sleeps past the check timeout while the checks run sees the checks pass after it wakes', async () => {
  const clock = sleepingComputer(2);
  const checks: ChecksProbe = {
    list: async () => 'some',
    watch: async () => (clock.now() < minutesToMs(5) ? 'pending' : 'pass'),
  };

  expect(await pollChecks(checks, OPTIONS, clock)).toBe('pass');
});

test('a user whose checks still run after the computer wakes sees the worker wait for the time left before the sleep', async () => {
  const clock = sleepingComputer(2);
  const checks: ChecksProbe = {
    list: async () => 'some',
    watch: async () => 'pending',
  };

  expect(await pollChecks(checks, OPTIONS, clock)).toBe('timeout');
  expect(clock.now()).toBe(minutesToMs(9 * 60));
});

test('a user whose computer sleeps during the last pause before the check timeout sees the checks pass after it wakes', async () => {
  const clock = sleepingComputer(60);
  const checks: ChecksProbe = {
    list: async () => 'some',
    watch: async () => (clock.now() < minutesToMs(8 * 60) ? 'pending' : 'pass'),
  };

  expect(await pollChecks(checks, OPTIONS, clock)).toBe('pass');
});

test('a user whose computer sleeps past the check timeout during a rate limit pause sees the checks pass after it wakes', async () => {
  const clock = sleepingComputer(1);
  let reads = 0;
  const checks: ChecksProbe = {
    list: async () => 'some',
    watch: async () => {
      reads += 1;
      if (reads === 1) {
        throw new Error('HTTP 429');
      }
      return 'pass';
    },
  };

  expect(await pollChecks(checks, OPTIONS, clock)).toBe('pass');
});
