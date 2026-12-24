export const MAX_TIMER_MS = 2_147_483_647;

export function timerMs(ms: number): number {
  return Math.min(ms, MAX_TIMER_MS);
}

export function minutesToMs(minutes: number): number {
  return minutes * 60_000;
}

export function daysToMs(days: number): number {
  return minutesToMs(days * 24 * 60);
}

export function secondsToMs(seconds: number): number {
  return seconds * 1000;
}

export type Deadline = {
  timedOut: () => boolean;
  clear: () => void;
};

const DEADLINE_STEP_MS = 1000;

export function deadline(ms: number | undefined, onExpire: () => void): Deadline {
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  const count = (leftMs: number): void => {
    const step = Math.min(leftMs, DEADLINE_STEP_MS);
    timer = setTimeout(() => {
      if (leftMs > step) {
        count(leftMs - step);
        return;
      }
      timedOut = true;
      onExpire();
    }, step);
  };
  if (ms !== undefined) {
    count(ms);
  }
  return { timedOut: () => timedOut, clear: () => clearTimeout(timer) };
}

export function elapsedMs(started: number): number {
  return Date.now() - started;
}

export type Clock = {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
};

export type Sleeper = { wake?: () => void };

export function wakeableSleep(
  sleeper: Sleeper,
  ms: number,
  stopped: boolean,
  woken?: AbortSignal,
): Promise<boolean> {
  return new Promise((resolve) => {
    if (stopped || woken?.aborted === true) {
      resolve(false);
      return;
    }
    const settle = (slept: boolean): void => {
      clearTimeout(timer);
      woken?.removeEventListener('abort', onWoken);
      sleeper.wake = undefined;
      resolve(slept);
    };
    const onWoken = (): void => settle(false);
    const timer = setTimeout(() => settle(true), timerMs(ms));
    sleeper.wake = () => settle(false);
    woken?.addEventListener('abort', onWoken, { once: true });
  });
}
