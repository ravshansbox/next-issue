import type { Issue } from '../shared/github.mts';
import { type Slot, Slots } from './slots.mts';
import { BASE_UNCHECKED } from './unsettled.mts';
import type { IssueReport } from '../shared/summary.mts';

export type IssueResult = IssueReport & { silent?: true };

type Batch = { issues: Issue[]; hitLimit: boolean; unsettled?: number[]; waiting?: number[] };

export type Loop = {
  issues: (running?: ReadonlySet<number>) => Promise<Issue[] | Batch>;
  process: (issue: Issue, slot?: Slot) => Promise<IssueResult>;
  stop: () => boolean;
  beforeClaim?: () => Promise<void>;
  concurrency?: number | (() => number);
  lookNow?: () => AbortSignal;
};

export type LoopResult = {
  reports: IssueReport[];
  stoppedAt?: number;
  error?: unknown;
  crash?: { failure: unknown };
};

type Settled = { issue: number; slot: Slot; report?: IssueResult; failure?: unknown };

type Tried = {
  ended: Set<number>;
  labels: Map<number, string | undefined>;
  blocked: Set<number>;
  held: Set<number>;
  labelSeen: Set<number>;
};

export async function runIssues(loop: Loop, seen = new Set<number>()): Promise<LoopResult> {
  const { concurrency = 1 } = loop;
  const slots = new Slots(typeof concurrency === 'function' ? concurrency : () => concurrency);
  const reports: IssueReport[] = [];
  const running = new Map<number, Promise<Settled>>();
  let stoppedAt: number | undefined;
  let error: unknown;
  let crash: { failure: unknown } | undefined;
  let claiming = true;
  let stopped = false;
  let unclaimed = true;
  let recount = false;
  let joined: AbortSignal | undefined;
  let woken: Promise<void> | undefined;
  const ended = new AbortController();
  const tried: Tried = {
    ended: new Set(),
    labels: new Map(),
    blocked: new Set(),
    held: new Set(),
    labelSeen: new Set(),
  };
  for (;;) {
    if (stopped && !loop.stop()) {
      stopped = false;
      stoppedAt = undefined;
      claiming = true;
    }
    const signal = loop.lookNow?.();
    const startedAgain = joined !== undefined && signal !== joined;
    if (signal !== joined) {
      joined = signal;
      woken = signal && aborted(signal, ended.signal);
    }
    if (startedAgain && (!claiming || !slots.open() || loop.stop())) {
      await loop.issues(new Set(running.keys())).catch(() => undefined);
    }
    if (claiming && (recount || (unclaimed && slots.open()))) {
      recount = false;
      try {
        ({ claiming, unclaimed } = await claimIssues(loop, seen, tried, { running, slots }));
        stopped = !claiming;
      } catch (failure) {
        error = failure;
        claiming = false;
      }
    }
    if (running.size === 0) {
      break;
    }
    const settled = await Promise.race([
      ...running.values(),
      slots.freed(),
      ...(woken === undefined ? [] : [woken]),
    ]);
    if (settled === undefined) {
      unclaimed = true;
      continue;
    }
    const { issue, slot, report, failure } = settled;
    running.delete(issue);
    slot.free();
    unclaimed = true;
    recount = true;
    if (report === undefined) {
      crash ??= { failure };
      claiming = false;
      stopped = false;
      continue;
    }
    if (report.silent === true) {
      tried.ended.add(issue);
      continue;
    }
    reports.push(report);
    if (retryable(report)) {
      tried.ended.add(issue);
    }
    if (report.labelSeen === true) {
      tried.labelSeen.add(issue);
    }
    if (report.blocked === true) {
      tried.blocked.add(issue);
    }
    if (report.reason === BASE_UNCHECKED) {
      tried.held.add(issue);
    }
    if (report.outcome === 'done') {
      readmit(seen, tried, tried.blocked);
    }
    if (report.halt === true || (claiming && loop.stop())) {
      stoppedAt ??= issue;
      claiming = false;
      stopped = true;
    }
    if (report.halt === true) {
      stopped = false;
    }
    if (report.outcome === 'done' && !claiming) {
      await loop.issues(new Set(running.keys())).catch(() => undefined);
    }
  }
  ended.abort();
  return loopResult(reports, stoppedAt, error, crash);
}

export function aborted(signal: AbortSignal, unlisten?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
    } else {
      signal.addEventListener('abort', () => resolve(), {
        once: true,
        ...(unlisten === undefined ? {} : { signal: unlisten }),
      });
    }
  });
}

function loopResult(
  reports: IssueReport[],
  stoppedAt: number | undefined,
  error: unknown,
  crash: { failure: unknown } | undefined,
): LoopResult {
  return {
    reports,
    ...(stoppedAt === undefined ? {} : { stoppedAt }),
    ...(error === undefined ? {} : { error }),
    ...(crash === undefined ? {} : { crash }),
  };
}

async function claimIssues(
  loop: Loop,
  seen: Set<number>,
  tried: Tried,
  pool: { running: Map<number, Promise<Settled>>; slots: Slots },
): Promise<{ claiming: boolean; unclaimed: boolean }> {
  if (loop.stop()) {
    return { claiming: false, unclaimed: false };
  }
  const batch = await loop.issues(new Set(pool.running.keys()));
  const { issues, hitLimit, unsettled, waiting }: Batch = Array.isArray(batch)
    ? { issues: batch, hitLimit: false }
    : batch;
  if (loop.stop()) {
    return { claiming: false, unclaimed: false };
  }
  readmitChanged(issues, waiting, seen, tried);
  if (unsettled !== undefined) {
    readmitSettled(seen, tried, unsettled);
  }
  let started = false;
  for (const issue of issues.filter((candidate) => !seen.has(candidate.number))) {
    if (!pool.slots.open()) {
      return { claiming: true, unclaimed: true };
    }
    await loop.beforeClaim?.();
    if (loop.stop()) {
      return { claiming: false, unclaimed: false };
    }
    if (!pool.slots.open()) {
      return { claiming: true, unclaimed: true };
    }
    started = true;
    seen.add(issue.number);
    const slot = pool.slots.claim();
    pool.running.set(
      issue.number,
      loop.process(issue, slot).then(
        (report) => ({ issue: issue.number, slot, report }),
        (failure: unknown) => ({ issue: issue.number, slot, failure }),
      ),
    );
  }
  return { claiming: true, unclaimed: started && hitLimit };
}

function retryable(report: IssueReport): boolean {
  return report.outcome !== 'done' && (report.outcome !== 'error' || report.handedOver === true);
}

function readmitChanged(
  issues: Issue[],
  waiting: number[] | undefined,
  seen: Set<number>,
  tried: Tried,
): void {
  const listed = new Map(issues.map((issue) => [issue.number, labelKey(issue)]));
  const open = new Set(issues.filter((issue) => !issue.closed).map((issue) => issue.number));
  for (const [number, labels] of tried.labels) {
    if (listed.has(number) && listed.get(number) !== labels) {
      tried.labels.delete(number);
      tried.blocked.delete(number);
      tried.held.delete(number);
      seen.delete(number);
    }
  }
  for (const number of tried.ended) {
    const answered =
      tried.labelSeen.has(number) &&
      open.has(number) &&
      waiting !== undefined &&
      !waiting.includes(number);
    if (answered) {
      seen.delete(number);
    } else {
      tried.labels.set(number, listed.get(number));
    }
  }
  tried.ended.clear();
  tried.labelSeen.clear();
}

function readmit(seen: Set<number>, tried: Tried, waiting: Set<number>): void {
  for (const number of waiting) {
    forget(seen, tried, number);
  }
  waiting.clear();
}

function readmitSettled(seen: Set<number>, tried: Tried, unsettled: number[]): void {
  for (const number of tried.held) {
    if (unsettled.every((other) => other === number)) {
      tried.held.delete(number);
      forget(seen, tried, number);
    }
  }
}

function forget(seen: Set<number>, tried: Tried, number: number): void {
  tried.ended.delete(number);
  tried.labels.delete(number);
  seen.delete(number);
}

function labelKey(issue: Issue): string {
  return [...issue.labels].sort().join('\n');
}

export function exitCode(reports: IssueReport[]): number {
  return reports.some((report) => report.outcome === 'needs-human' || report.outcome === 'error')
    ? 1
    : 0;
}

export function handled(reports: IssueReport[]): number {
  return reports.filter((report) => report.outcome !== 'skipped').length;
}
