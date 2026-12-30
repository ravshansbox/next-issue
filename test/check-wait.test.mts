import { expect, test, type TestContext } from 'vitest';
import { pollChecks } from '../src/worker/check-poll.mts';
import { fakeClock } from './fake-clock.mts';
import { harness } from './harness.mts';

test('a user whose repository has no checks gets the landed change done', async (t) => {
  const target = await harness(t, { baseChecks: ['none'] });
  expect((await target.run()).outcome).toBe('done');
});

async function slowChecks(
  t: TestContext,
  passesAtMs: number,
  checkIntervalSeconds = 60,
  readsMs: number[] = [],
) {
  const target = await harness(t, {
    config: { checkGraceSeconds: 60, checkIntervalSeconds, checkTimeoutMinutes: 2 },
  });
  const clock = fakeClock();
  target.context.ports.waitForCiChecks = (_repo, _sha, _base, options) =>
    pollChecks(
      {
        list: async () => {
          await clock.sleep(readsMs.shift() ?? 100);
          return 'some';
        },
        watch: async () => (clock.now() >= passesAtMs ? 'pass' : 'pending'),
      },
      options,
      clock,
    );
  return { target, clock };
}

test('a user whose base checks pass after 90 seconds with a two-minute timeout sees the landed issue close', async (t) => {
  const { target } = await slowChecks(t, 90_000);

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(target.closed).toStrictEqual([7]);
});

test('a user whose base checks are still pending after a two-minute timeout gets the issue handed over within that time', async (t) => {
  const { target, clock } = await slowChecks(t, Infinity);

  const report = await target.run();

  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('main checks timeout');
  expect(target.closed).toStrictEqual([]);
  expect(clock.now()).toBeLessThanOrEqual(120_000);
});

test('a user whose base checks pass just before a poll that fits within the timeout sees the landed issue close', async (t) => {
  const { target } = await slowChecks(t, 115_500, 58);

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(target.closed).toStrictEqual([7]);
});

test('a user whose base check reads vary in speed still sees the landed issue close when a scheduled poll finds the pass', async (t) => {
  const { target } = await slowChecks(t, 117_000, 58, [1000, 2000]);

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(target.closed).toStrictEqual([7]);
});
