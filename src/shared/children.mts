import { AsyncLocalStorage } from 'node:async_hooks';
import type { ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

type Hold = () => number | undefined;

export type RunChildren = {
  groups: Set<number>;
  stoppers: Set<() => void>;
  holds: Map<() => void, Hold>;
  stopped: boolean;
};

const groups = new Set<number>();

const stoppers = new Set<() => void>();

const undos = new Set<() => void>();

const current = new AsyncLocalStorage<RunChildren>();

const runs = new Set<RunChildren>();

const issueScopes = new AsyncLocalStorage<{ failure?: Error }>();

const endingGroups = new Set<number>();

const childrenEndedWaiters = new Set<() => void>();

const STOP_GRACE_MS = 10_000;

export function runChildren(): RunChildren {
  return { groups: new Set(), stoppers: new Set(), holds: new Map(), stopped: false };
}

export function withRunChildren<T>(children: RunChildren, body: () => Promise<T>): Promise<T> {
  return current.run(children, async () => {
    runs.add(children);
    try {
      return await body();
    } finally {
      runs.delete(children);
    }
  });
}

function stopAll(children: Pick<RunChildren, 'groups' | 'stoppers'>, signal: NodeJS.Signals): void {
  for (const stopper of children.stoppers) {
    stopper();
  }
  children.stoppers.clear();
  for (const pid of children.groups) {
    if (signal !== 'SIGKILL' && endingGroups.has(pid)) {
      continue;
    }
    try {
      process.kill(-pid, signal);
    } catch {}
  }
  children.groups.clear();
}

export function stopRunChildren(children: RunChildren, graceMs = STOP_GRACE_MS): void {
  children.stopped = true;
  const running = [...children.groups];
  stopAll(children, 'SIGINT');
  escalate(running, ['SIGTERM', 'SIGKILL'], graceMs);
}

export function stopRunChildrenAfterTools(children: RunChildren): void {
  const held: Array<{ stopper: () => void; pid: number }> = [];
  for (const [stopper, hold] of children.holds) {
    const pid = hold();
    if (pid !== undefined) {
      held.push({ stopper, pid });
      children.stoppers.delete(stopper);
      children.groups.delete(pid);
    }
  }
  stopRunChildren(children);
  for (const { stopper, pid } of held) {
    children.stoppers.add(stopper);
    children.groups.add(pid);
  }
}

function escalate(running: number[], signals: NodeJS.Signals[], graceMs: number): void {
  const [signal, ...later] = signals;
  if (running.length === 0 || signal === undefined) {
    return;
  }
  setTimeout(() => {
    const left = running.filter((pid) => groups.has(pid));
    for (const pid of left) {
      try {
        process.kill(-pid, signal);
      } catch {}
    }
    escalate(left, later, graceMs);
  }, graceMs).unref();
}

function escalateAll(
  signals: NodeJS.Signals[],
  killed: Set<number>,
  ended: () => void,
  graceMs: number,
): void {
  setTimeout(() => {
    const [signal, ...later] = signals;
    const left = [...groups].filter((pid) => !killed.has(pid));
    if (signal === undefined && left.length === 0) {
      ended();
      return;
    }
    const sending = signal ?? 'SIGKILL';
    for (const pid of left) {
      try {
        process.kill(-pid, sending);
      } catch {}
      if (sending === 'SIGKILL') {
        killed.add(pid);
      }
    }
    escalateAll(later, killed, ended, graceMs);
  }, graceMs).unref();
}

export function withIssueScope<T>(body: () => Promise<T>): Promise<T> {
  return issueScopes.run({}, body);
}

export function failIssue(failure: Error): void {
  const scope = issueScopes.getStore();
  if (scope !== undefined) {
    scope.failure ??= failure;
  }
}

export function issueFailure(): Error | undefined {
  return issueScopes.getStore()?.failure;
}

export function runStopped(): boolean {
  return current.getStore()?.stopped === true || issueFailure() !== undefined;
}

export function evenWhenStopped<T>(body: () => Promise<T>): Promise<T> {
  return current.run(runChildren(), () => issueScopes.run({}, body));
}

export function refuseWhenStopped(): void {
  if (runStopped()) {
    throw new Error('The run stopped.');
  }
}

export function onStop(stopper: () => void, hold?: Hold): () => void {
  const children = current.getStore();
  guard();
  stoppers.add(stopper);
  children?.stoppers.add(stopper);
  if (hold !== undefined) {
    children?.holds.set(stopper, hold);
  }
  return () => {
    stoppers.delete(stopper);
    children?.stoppers.delete(stopper);
    children?.holds.delete(stopper);
    unguard();
  };
}

export async function sleepUntilStopped(ms: number): Promise<void> {
  if (runStopped()) {
    return;
  }
  const controller = new AbortController();
  const forget = onStop(() => controller.abort());
  await delay(ms, undefined, { signal: controller.signal })
    .catch(() => undefined)
    .finally(forget);
}

export function onKill(undo: () => void): () => void {
  undos.add(undo);
  return () => {
    undos.delete(undo);
  };
}

let ending: (() => void) | undefined;

let beforeExiting: (() => void) | undefined;

export function stopChildren(
  signal: NodeJS.Signals,
  beforeExit?: () => void,
  graceMs = STOP_GRACE_MS,
): void {
  beforeExiting ??= beforeExit;
  if (ending !== undefined) {
    return;
  }
  for (const children of runs) {
    children.stopped = true;
  }
  const running = [...groups];
  stopAll({ groups: new Set(running), stoppers }, signal);
  runUndos();
  process.off('SIGTERM', onTerminate);
  process.off('SIGHUP', onHangUp);
  const exit = (): void => {
    if (ending === exitOnceEnded) {
      ending = undefined;
      const release = beforeExiting;
      beforeExiting = undefined;
      try {
        release?.();
      } catch {}
      process.kill(process.pid, signal);
    }
  };
  const exitOnceEnded = (): void => {
    setImmediate(() => {
      if (groups.size === 0) {
        exit();
      }
    });
  };
  ending = exitOnceEnded;
  if (running.length === 0) {
    exit();
    return;
  }
  escalateAll(['SIGTERM', 'SIGKILL'], new Set(), exit, graceMs);
}

function runUndos(): void {
  for (const undo of undos) {
    try {
      undo();
    } catch {}
  }
  undos.clear();
}

export function killChildren(): void {
  for (const children of runs) {
    children.stopped = true;
  }
  stopAll({ groups: new Set(groups), stoppers }, 'SIGKILL');
  runUndos();
}

export function childrenEnded(): Promise<void> {
  if (groups.size === 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => childrenEndedWaiters.add(resolve));
}

const onTerminate = (): void => stopChildren('SIGTERM');

const onHangUp = (): void => stopChildren('SIGHUP');

function guard(): void {
  if (groups.size === 0 && stoppers.size === 0) {
    process.on('SIGTERM', onTerminate);
    process.on('SIGHUP', onHangUp);
  }
}

function unguard(): void {
  if (groups.size === 0 && stoppers.size === 0) {
    process.off('SIGTERM', onTerminate);
    process.off('SIGHUP', onHangUp);
  }
}

export function watch(pid: number | undefined): () => void {
  if (pid === undefined) {
    return () => undefined;
  }
  guard();
  groups.add(pid);
  const children = current.getStore();
  children?.groups.add(pid);
  return () => {
    children?.groups.delete(pid);
    unwatch(pid);
  };
}

function unwatch(pid: number): void {
  groups.delete(pid);
  if (groups.size === 0) {
    for (const resolve of childrenEndedWaiters) {
      resolve();
    }
    childrenEndedWaiters.clear();
  }
  unguard();
  ending?.();
}

export function killTree(child: ChildProcess): void {
  signalTree(child, 'SIGKILL');
}

export function endTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined || endingGroups.has(pid)) {
    return;
  }
  endingGroups.add(pid);
  const exited = child.exitCode !== null || child.signalCode !== null;
  const timer = setTimeout(() => {
    killTree(child);
    if (exited) {
      endingGroups.delete(pid);
    }
  }, STOP_GRACE_MS);
  if (exited) {
    timer.unref();
  } else {
    child.once('exit', () => {
      clearTimeout(timer);
      endingGroups.delete(pid);
    });
  }
  signalTree(child, 'SIGTERM');
}

function signalTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) {
    child.kill(signal);
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}
