import { sleepUntilStopped } from '../shared/children.mts';
import { type Clock, timerMs } from '../shared/durations.mts';

export type Polling = {
  intervalSeconds: number;
  timeoutMs: number;
};

export const REAL_CLOCK: Clock = {
  now: () => Date.now(),
  sleep: (ms) => sleepUntilStopped(ms),
};

const LAST_READ_MS = 5000;

export function pause(clock: Clock, wantedMs: number, rest: number): Promise<void> {
  const reserved = rest > LAST_READ_MS ? rest - LAST_READ_MS : rest;
  const sleepMs = wantedMs < rest ? wantedMs : Math.min(wantedMs, reserved);
  return clock.sleep(timerMs(sleepMs));
}
