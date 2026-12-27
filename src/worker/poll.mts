import { sleepUntilStopped } from '../shared/children.mts';
import { type Clock, secondsToMs, timerMs } from '../shared/durations.mts';

export type Polling = {
  intervalSeconds: number;
  timeoutMs: number;
};

export const REAL_CLOCK: Clock = {
  now: () => Date.now(),
  sleep: (ms) => sleepUntilStopped(ms),
};

export function pause(clock: Clock, options: Polling, rest: number): Promise<void> {
  return clock.sleep(timerMs(Math.min(secondsToMs(options.intervalSeconds), rest)));
}
