import { type AccountError, passesWithTime } from './agents.mts';
import { BASE_UNCHECKED } from './unsettled.mts';
import type { Issue } from '../shared/github.mts';
import type { IssueReport } from '../shared/summary.mts';
import { type Switch, onOff } from './switch.mts';
import { aborted, handled, type Loop, type LoopResult, runIssues } from './loop.mts';

export type Hunter = {
  cap: number;
  ready: (running: ReadonlySet<number>, failed: ReadonlySet<number>) => Promise<Issue[]>;
  hunt: (count: number) => Promise<boolean>;
  wait: (minutes: number, signal: AbortSignal) => Promise<void>;
};

export type Watch = Loop & {
  wait: (minutes: number, woken?: AbortSignal) => Promise<boolean>;
  passEnd: (reports: IssueReport[]) => Promise<void>;
  unreadable: (error: unknown) => void;
  unavailable: (issue: number, failure: AccountError) => void;
  agentCalls: () => number;
  hunter?: Hunter;
  hunting?: Switch;
  watching?: Switch;
  beforeHunt?: () => Promise<void>;
  beforePass?: () => Promise<void>;
};

const BACK_OFF_MINUTES = [1, 2, 3, 5, 10];

export async function watchIssues(watch: Watch): Promise<LoopResult> {
  const running = new Set<number>();
  const failed = new Set<number>();
  const ended = new AbortController();
  let currentHunt: Promise<unknown> = Promise.resolve();
  const hunter: Hunter | undefined = watch.hunter && {
    ...watch.hunter,
    get cap() {
      return watch.hunter!.cap;
    },
    hunt: (count) => {
      const hunt = watch.hunter!.hunt(count);
      currentHunt = hunt.catch(() => undefined);
      return hunt;
    },
  };
  const { lookNow, wake } = wakeable(watch.lookNow);
  const hunting =
    hunter === undefined
      ? undefined
      : keepHunting({ ...watch, hunter }, running, failed, ended.signal, wake);
  try {
    return await watchPasses(failed, () => currentHunt, {
      ...watch,
      lookNow,
      process: async (issue, slot) => {
        running.add(issue.number);
        try {
          const report = await watch.process(issue, slot);
          recordFailures(failed, [report]);
          return report;
        } finally {
          running.delete(issue.number);
        }
      },
    });
  } finally {
    ended.abort();
    await hunting;
  }
}

function wakeable(outer?: () => AbortSignal): { lookNow: () => AbortSignal; wake: () => void } {
  let own = new AbortController();
  let source: AbortSignal | undefined;
  let combined: AbortSignal | undefined;
  return {
    lookNow: () => {
      const next = outer?.();
      if (combined === undefined || next !== source) {
        source = next;
        combined = next === undefined ? own.signal : AbortSignal.any([next, own.signal]);
      }
      return combined;
    },
    wake: () => {
      own.abort();
      own = new AbortController();
      combined = undefined;
    },
  };
}

async function keepHunting(
  watch: Watch,
  running: Set<number>,
  failed: ReadonlySet<number>,
  signal: AbortSignal,
  filed: () => void,
): Promise<void> {
  const hunting = watch.hunting ?? onOff(true);
  while (!signal.aborted) {
    await huntIssues(
      watch.hunter!,
      hunting,
      running,
      failed,
      watch.issues,
      () => signal.aborted || watch.stop(),
      signal,
      filed,
      watch.beforeHunt,
    );
    const changes = [signal, hunting.changed(), watch.watching?.changed()];
    await aborted(AbortSignal.any(changes.filter((entry) => entry !== undefined)));
  }
}

async function huntIssues(
  hunter: Hunter,
  hunting: Switch,
  running: Set<number>,
  failed: ReadonlySet<number>,
  issues: Loop['issues'],
  stopped: () => boolean,
  signal: AbortSignal,
  filed: () => void,
  beforeHunt?: () => Promise<void>,
): Promise<void> {
  let step = 0;
  while (!stopped()) {
    if (!hunting.on()) {
      await aborted(AbortSignal.any([signal, hunting.changed()]));
      step = 0;
      continue;
    }
    const changed = hunting.changed();
    const ready = await hunter.ready(running, failed).catch(() => undefined);
    if (stopped()) {
      return;
    }
    const waiting = ready?.filter((issue) => !running.has(issue.number)).length;
    if (waiting !== undefined && waiting < hunter.cap && hunting.on()) {
      await beforeHunt?.();
      if (stopped()) {
        return;
      }
      if (!hunting.on()) {
        continue;
      }
      if (await hunter.hunt(hunter.cap - waiting)) {
        step = 0;
        await issues(running).catch(() => undefined);
        filed();
      }
    }
    if (stopped() || !hunting.on()) {
      continue;
    }
    if (changed.aborted) {
      step = 0;
    }
    await hunter.wait(backOffMinutes(step), AbortSignal.any([signal, changed]));
    if (changed.aborted) {
      step = 0;
    } else {
      step += 1;
    }
  }
}

type Unavailable = { issue: number; failure: AccountError };

async function watchPasses(
  failed: Set<number>,
  currentHunt: () => Promise<unknown>,
  watch: Watch,
): Promise<LoopResult> {
  const reports: IssueReport[] = [];
  let passStep = 0;
  let accountStep = 0;
  let callsAtLastFailure: number | undefined;
  const watching = (): boolean => watch.watching?.on() ?? true;
  const stopCancelled = async (): Promise<boolean> => {
    if (!watch.stop()) {
      return false;
    }
    const joined = watch.lookNow?.();
    await Promise.race([currentHunt(), ...(joined === undefined ? [] : [aborted(joined)])]);
    return !watch.stop() && watching();
  };
  for (;;) {
    await watch.beforePass?.();
    const crashes: Array<{ issue: number; failure: unknown }> = [];
    const pass = await runIssues(
      {
        ...watch,
        process: (issue, slot) =>
          watch.process(issue, slot).catch((failure: unknown) => {
            crashes.push({ issue: issue.number, failure });
            throw failure;
          }),
      },
      new Set(failed),
    );
    addReports(reports, pass.reports);
    const unavailable = crashes.filter((crash): crash is Unavailable =>
      passesWithTime(crash.failure),
    );
    const crashed = pass.crash !== undefined;
    const lasting = crashes.find((crash) => !passesWithTime(crash.failure));
    if (lasting !== undefined) {
      return { ...pass, reports, crash: { failure: lasting.failure } };
    }
    if (crashed && !watching()) {
      return { ...pass, reports };
    }
    const ended = (): LoopResult => (crashed && !watching() ? { ...pass, reports } : { reports });
    recordFailures(failed, pass.reports);
    if (handled(pass.reports) > 0) {
      await watch.passEnd(pass.reports);
      if (!crashed && pass.reports.some(progressed)) {
        passStep = 0;
      }
    }
    if (pass.error !== undefined) {
      if (!watching()) {
        return { ...pass, reports };
      }
      watch.unreadable(pass.error);
    }
    const calls = watch.agentCalls();
    if (calls !== callsAtLastFailure) {
      accountStep = 0;
      callsAtLastFailure = calls;
    }
    if (crashed) {
      for (const { issue, failure } of unavailable) {
        watch.unavailable(issue, failure);
      }
    }
    const halted = pass.reports.some((report) => report.halt === true);
    if (pass.stoppedAt !== undefined && (halted || watch.stop())) {
      if (!halted && (await stopCancelled())) {
        continue;
      }
      return { reports, stoppedAt: pass.stoppedAt };
    }
    if (watch.stop() || !watching()) {
      if (await stopCancelled()) {
        continue;
      }
      return ended();
    }
    const minutes = backOffMinutes(crashed ? accountStep : passStep);
    if (crashed) {
      accountStep += 1;
    } else {
      passStep += 1;
    }
    const woken = AbortSignal.any(
      [watch.watching?.changed(), watch.lookNow?.()].filter(
        (signal): signal is AbortSignal => signal !== undefined,
      ),
    );
    if (!(await watch.wait(minutes, woken))) {
      if (!woken.aborted || watch.stop() || !watching()) {
        if (await stopCancelled()) {
          continue;
        }
        return ended();
      }
      passStep = 0;
      accountStep = 0;
    }
  }
}

function progressed(report: IssueReport): boolean {
  return report.outcome !== 'skipped' && report.reason !== BASE_UNCHECKED;
}

function addReports(reports: IssueReport[], pass: IssueReport[]): void {
  for (const report of pass) {
    const skip = reports.findIndex(
      (entry) => entry.issue === report.issue && entry.outcome === 'skipped',
    );
    if (report.outcome !== 'skipped' && skip >= 0) {
      reports[skip] = report;
    } else if (
      report.outcome !== 'skipped' ||
      reports.every((entry) => entry.issue !== report.issue)
    ) {
      reports.push(report);
    }
  }
}

function recordFailures(failed: Set<number>, reports: IssueReport[]): void {
  for (const report of reports) {
    if (report.outcome === 'error' && report.handedOver !== true && report.unreachable !== true) {
      failed.add(report.issue);
    }
  }
}

export function backOffMinutes(step: number): number {
  return BACK_OFF_MINUTES[Math.min(step, BACK_OFF_MINUTES.length - 1)]!;
}
