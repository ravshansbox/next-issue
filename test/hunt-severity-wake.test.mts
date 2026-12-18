import assert from 'node:assert/strict';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import timers from 'node:timers/promises';
import { givenStartFlags, parseArgs } from '../src/shared/args.mts';
import { minutesToMs } from '../src/shared/durations.mts';
import { startProgress } from '../src/worker/progress.mts';
import { watchRun } from '../src/worker/run.mts';
import {
  joinRun,
  newRun,
  requestStop,
  runControls,
  setHunting,
} from '../src/worker/worker-run.mts';
import { harness } from './harness.mts';
import { until } from './helpers.mts';

for (const [command, lowerSeverity] of [
  ['hunt on --severity low', (run) => setHunting(run, true, 'low')],
  ['start --hunt-severity low', (run) => joinRun(run, givenStartFlags(['--hunt-severity', 'low']))],
] satisfies [string, (run: ReturnType<typeof newRun>) => unknown][]) {
  test(`a user who runs ${command} during hunter back-off sees a new hunt at low and a one-minute wait`, async (t) => {
    const target = await harness(t);
    const realDelay = timers.setTimeout;
    const delay = t.mock.method(
      timers,
      'setTimeout',
      (...parameters: Parameters<typeof realDelay>) => {
        const [milliseconds, value] = parameters;
        if (milliseconds !== minutesToMs(1)) {
          return realDelay(...parameters);
        }
        restoreDelay();
        return Promise.resolve(value);
      },
    );
    const restoreDelay = () => {
      delay.mock.restore();
      syncBuiltinESMExports();
    };
    syncBuiltinESMExports();
    t.after(restoreDelay);
    const run = newRun({ ...startProgress(true), watching: true, huntSeverity: 'medium' });
    const controls = runControls(run, (next) => {
      run.progress = next;
    });
    target.context.huntSeverity = () => controls.huntSeverity?.() ?? 'medium';
    const result = watchRun(
      parseArgs(['start', '--hunt', 'on']),
      { issues: async () => [], process: () => target.run(), stop: controls.interrupts.afterIssue },
      target.context,
      controls,
      async () => undefined,
    );
    t.after(async () => {
      requestStop(run, 'issue');
      await result;
    });

    const waits = () =>
      target.events.filter((record) => record.kind === 'hunt.wait').map((record) => record.minutes);
    await until(() => waits().length === 2, 'the second hunter wait');
    assert.deepEqual(waits(), [1, 2]);
    assert.equal(target.prompts.length, 1);
    lowerSeverity(run);
    await until(() => waits().length === 3, 'the hunt at the new severity');
    assert.equal(target.prompts.length, 2);
    assert.match(target.prompts[1]!.prompt, /File high, medium and low findings\./);
    assert.deepEqual(waits(), [1, 2, 1]);
  });
}
