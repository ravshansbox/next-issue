import { expect, test } from 'vitest';
import { type CheckState, type ChecksProbe, pollChecks } from '../src/worker/check-poll.mts';
import { runChildren, stopRunChildren, withRunChildren } from '../src/shared/children.mts';
import { secondsToMs } from '../src/shared/durations.mts';
import { fakeClock } from './fake-clock.mts';

const OPTIONS = { intervalSeconds: 10, graceMs: 60_000, timeoutMs: 300_000 };

function probe(list: Array<'none' | 'some'>, watch: CheckState[]): ChecksProbe & { polls: number } {
  const state = {
    polls: 0,
    list: async () => {
      const next = list[Math.min(state.polls, list.length - 1)]!;
      state.polls += 1;
      return next;
    },
    watch: async () => watch.shift() ?? 'pass',
  };
  return state;
}

test('the worker waits out the grace time on a passing build before it reports pass', async () => {
  const target = probe(['some'], ['pass']);
  const time = fakeClock();
  expect(await pollChecks(target, OPTIONS, time)).toBe('pass');
  expect(time.time).toBe(60_000);
});

test('the worker reports fail for a check that fails after the first checks passed', async () => {
  const target = probe(['some'], ['pass', 'pass', 'fail']);
  const time = fakeClock();
  expect(await pollChecks(target, OPTIONS, time)).toBe('fail');
  expect(time.time).toBe(20_000);
});

test('the worker reports fail for a build that fails', async () => {
  expect(await pollChecks(probe(['some'], ['fail']), OPTIONS, fakeClock())).toBe('fail');
});

test('the worker waits and asks again while a build is pending', async () => {
  const target = probe(['some'], ['pending', 'pending', 'pass']);
  const time = fakeClock();
  expect(await pollChecks(target, { ...OPTIONS, graceMs: 0 }, time)).toBe('pass');
  expect(time.time).toBe(20_000);
});

test('the worker does not read a check that starts late as no check', async () => {
  const target = probe(['none', 'none', 'some'], ['pass']);
  const time = fakeClock();
  expect(await pollChecks(target, OPTIONS, time)).toBe('pass');
  expect(time.time).toBe(60_000);
});

test('the worker reports none when no check shows up within the grace time', async () => {
  const target = probe(['none'], []);
  const time = fakeClock();
  expect(await pollChecks(target, OPTIONS, time)).toBe('none');
  expect(time.time).toBe(60_000);
});

for (const first of ['none', 'pass'] as const) {
  test(`a user whose slow checks read returns ${first} after the grace time sees a check that failed since then`, async () => {
    const time = fakeClock();
    let reads = 0;
    const target: ChecksProbe = {
      list: async () => {
        reads += 1;
        if (reads > 1) {
          return 'some';
        }
        time.time = 61_000;
        return first === 'none' ? 'none' : 'some';
      },
      watch: async () => (reads > 1 ? 'fail' : 'pass'),
    };
    expect(await pollChecks(target, OPTIONS, time)).toBe('fail');
  });
}

test('a user with no grace time sees the checks pass after the first slow read', async () => {
  const time = fakeClock();
  const target: ChecksProbe = {
    list: async () => 'some',
    watch: async () => {
      time.time += 61_000;
      return 'pass';
    },
  };
  expect(await pollChecks(target, { ...OPTIONS, graceMs: 0 }, time)).toBe('pass');
  expect(time.time).toBe(61_000);
});

test('the worker times out at the deadline instead of accepting an earlier pass when the grace period runs into the timeout', async () => {
  const time = fakeClock();
  const target = probe(['some'], ['pass']);
  const options = { intervalSeconds: 15, graceMs: 60_000, timeoutMs: 60_000 };
  expect(await pollChecks(target, options, time)).toBe('timeout');
  expect(time.time).toBe(60_000);
});

test('the worker times out at the deadline instead of accepting an earlier none when the grace period runs into the timeout', async () => {
  const time = fakeClock();
  const target = probe(['none'], []);
  const options = { intervalSeconds: 15, graceMs: 60_000, timeoutMs: 60_000 };
  expect(await pollChecks(target, options, time)).toBe('timeout');
  expect(time.time).toBe(60_000);
});

test('the worker times out at the deadline when no check shows up and the grace time is longer than the timeout', async () => {
  const time = fakeClock();
  const options = { intervalSeconds: 15, graceMs: 120_000, timeoutMs: 60_000 };
  expect(await pollChecks(probe(['none'], []), options, time)).toBe('timeout');
  expect(time.time).toBe(60_000);
});

test('the worker reports timeout for a build still pending at the deadline', async () => {
  const options = { intervalSeconds: 15, graceMs: 60_000, timeoutMs: 60_000 };
  expect(
    await pollChecks(
      probe(['some'], ['pass', 'pending', 'pending', 'pending', 'pending']),
      options,
      fakeClock(),
    ),
  ).toBe('timeout');
});

test('the worker reports none at once when the grace time is zero', async () => {
  const target = probe(['none'], []);
  const time = fakeClock();
  expect(await pollChecks(target, { ...OPTIONS, graceMs: 0 }, time)).toBe('none');
  expect(time.time).toBe(0);
});

test('the worker stops waiting for the checks at the deadline', async () => {
  const time = fakeClock();
  const target: ChecksProbe = {
    list: async () => 'some',
    watch: async () => 'pending',
  };
  expect(await pollChecks(target, OPTIONS, time)).toBe('timeout');
  expect(time.time).toBe(OPTIONS.timeoutMs);
});

test('the worker reports a rate limit when GitHub refuses a checks read at the deadline', async () => {
  const time = fakeClock();
  const target: ChecksProbe = {
    list: async () => {
      time.time = OPTIONS.timeoutMs;
      throw new Error('HTTP 429');
    },
    watch: async () => 'pass',
  };
  expect(await pollChecks(target, OPTIONS, time)).toBe('limited');
});

test('a user whose checks pass while the worker waits out a rate limit at the end of the check timeout sees the checks pass', async () => {
  const time = fakeClock();
  const target: ChecksProbe = {
    list: async () => 'some',
    watch: async () => {
      if (time.time < 30_000) {
        throw new Error('HTTP 429');
      }
      return 'pass';
    },
  };
  expect(await pollChecks(target, { ...OPTIONS, graceMs: 0, timeoutMs: 60_000 }, time)).toBe(
    'pass',
  );
});

test('a user whose checks read returns pass at the deadline sees the checks pass', async () => {
  const time = fakeClock();
  const target: ChecksProbe = {
    list: async () => 'some',
    watch: async () => {
      time.time = OPTIONS.timeoutMs;
      return 'pass';
    },
  };
  expect(await pollChecks(target, OPTIONS, time)).toBe('pass');
});

test('a user whose checks read returns none at the deadline sees no checks', async () => {
  const time = fakeClock();
  const target: ChecksProbe = {
    list: async () => {
      time.time = OPTIONS.timeoutMs;
      return 'none';
    },
    watch: async () => 'pass',
  };
  expect(await pollChecks(target, OPTIONS, time)).toBe('none');
});

test('a user whose checks read returns pending at the deadline sees a timeout', async () => {
  const time = fakeClock();
  const target: ChecksProbe = {
    list: async () => 'some',
    watch: async () => {
      time.time = OPTIONS.timeoutMs;
      return 'pending';
    },
  };
  expect(await pollChecks(target, OPTIONS, time)).toBe('timeout');
});

test('a user whose checks read fails at the deadline sees a timeout', async () => {
  const time = fakeClock();
  const target: ChecksProbe = {
    list: async () => 'some',
    watch: async () => {
      time.time = OPTIONS.timeoutMs;
      throw new Error('network');
    },
  };
  expect(await pollChecks(target, OPTIONS, time)).toBe('timeout');
});

test('a run stopped now whose deadline passes during the wait gets the stop and not a timeout', async () => {
  const children = runChildren();
  const target: ChecksProbe = {
    list: async () => 'some',
    watch: async () => {
      stopRunChildren(children);
      return 'pending';
    },
  };
  const options = { ...OPTIONS, timeoutMs: secondsToMs(OPTIONS.intervalSeconds) };
  await expect(
    withRunChildren(children, () => pollChecks(target, options, fakeClock())),
  ).rejects.toThrow(/The run stopped\./);
});

test('the worker gives the check watch only the time that is left', async () => {
  const seen: number[] = [];
  const target: ChecksProbe = {
    list: async () => 'some',
    watch: async (timeoutMs) => {
      seen.push(timeoutMs);
      return 'pending';
    },
  };
  expect(await pollChecks(target, { ...OPTIONS, timeoutMs: 25_000 }, fakeClock())).toBe('timeout');
  expect(seen).toStrictEqual([25_000, 15_000, 5_000]);
});

test('the worker passes on a timeout from the check watch', async () => {
  expect(await pollChecks(probe(['some'], ['timeout']), OPTIONS, fakeClock())).toBe('timeout');
});

test('the worker tries a check read again when it fails once', async () => {
  let calls = 0;
  const target: ChecksProbe = {
    list: async () => {
      calls += 1;
      if (calls === 1) {
        throw new Error('network');
      }
      return 'some';
    },
    watch: async () => 'pass',
  };
  const time = fakeClock();
  expect(await pollChecks(target, { ...OPTIONS, graceMs: 0 }, time)).toBe('pass');
  expect(time.time).toBe(10_000);
});

test('the worker tries a check watch again when it fails once', async () => {
  let calls = 0;
  const target: ChecksProbe = {
    list: async () => 'some',
    watch: async () => {
      calls += 1;
      if (calls === 1) {
        throw new Error('network');
      }
      return 'pass';
    },
  };
  const time = fakeClock();
  expect(await pollChecks(target, { ...OPTIONS, graceMs: 0 }, time)).toBe('pass');
  expect(time.time).toBe(10_000);
});

test('the worker passes on the error of a check read that keeps failing', async () => {
  const target: ChecksProbe = {
    list: async () => {
      throw new Error('network');
    },
    watch: async () => 'pass',
  };
  const time = fakeClock();
  await expect(pollChecks(target, OPTIONS, time)).rejects.toThrow(/network/);
  expect(time.time).toBe(20_000);
});
