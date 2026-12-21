import assert from 'node:assert/strict';
import { test } from 'vitest';
import { type ChecksProbe, type CheckState, pollChecks } from '../src/worker/check-poll.mts';
import { fakeClock } from './fake-clock.mts';

const OPTIONS = { intervalSeconds: 10, graceMs: 60_000, timeoutMs: 300_000 };

function deadlineProbe(state: CheckState, time: ReturnType<typeof fakeClock>): ChecksProbe {
  return {
    list: async () => 'some',
    watch: async () => {
      time.time = OPTIONS.timeoutMs;
      return state;
    },
  };
}

test('a user whose checks read returns fail at the deadline sees the checks fail', async () => {
  const time = fakeClock();
  assert.equal(await pollChecks(deadlineProbe('fail', time), OPTIONS, time), 'fail');
});

test('a user whose checks read returns cancelled at the deadline sees the checks cancelled', async () => {
  const time = fakeClock();
  assert.equal(await pollChecks(deadlineProbe('cancelled', time), OPTIONS, time), 'cancelled');
});

test('a user whose checks read returns cut at the deadline sees the checks cut', async () => {
  const time = fakeClock();
  assert.equal(await pollChecks(deadlineProbe('cut', time), OPTIONS, time), 'cut');
});
