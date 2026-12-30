import type { Cli, HuntSeverity } from './config.mts';
import { isRecord } from './records.mts';
import type { RunSummary } from './summary.mts';

export type RunStatus = 'running' | 'stopping' | 'finished' | 'stopped' | 'failed';

export type Upgrade = { from: string; to: string; resumes?: boolean };

export type Launch = { command: string; args: string[] };

export type IssueStep = 'implementing' | 'reviewing' | 'fixing' | 'landing' | 'waiting-for-checks';

export type RunningIssue = { issue: number; step?: IssueStep; round?: number };

export const QUEUE_SHOWN = 5;

export type QueuedIssue = { issue: number; blockedBy?: string[] };

export type Queue = { issues: QueuedIssue[]; hitLimit: boolean };

export type Progress = {
  status: RunStatus;
  issues: RunningIssue[];
  hunting: boolean;
  hunt?: boolean;
  watching?: boolean;
  cli?: Cli;
  nextCli?: Cli;
  model?: string;
  huntSeverity?: HuntSeverity;
  waiting?: number[];
  ready?: Queue;
  resumable?: number[];
  pending?: Queue;
  blocked?: Queue;
  upgrade?: Upgrade;
  cancellable?: boolean;
  error?: string;
  looking?: boolean;
  nextLook?: string;
};

export function going(progress: Progress | undefined): boolean {
  return progress?.status === 'running' || progress?.status === 'stopping';
}

export const STOP_POINTS = ['issue', 'round', 'force', 'now'] as const;

export type StopPoint = (typeof STOP_POINTS)[number];

export type ClientMessage =
  | { type: 'hello'; version: string; launch?: Launch }
  | {
      type: 'start';
      root: string;
      args?: string[];
      resume?: boolean;
      cancelStop?: boolean;
      id?: string;
    }
  | { type: 'stop'; root: string; after?: StopPoint; id?: string }
  | { type: 'hunt'; root: string; on: boolean; severity?: HuntSeverity; id?: string }
  | { type: 'watch'; root: string; on: boolean; id?: string };

export type WorkerMessage =
  | { type: 'hello'; version: string }
  | { type: 'runs'; runs: Record<string, Progress>; id?: string; started?: true }
  | { type: 'output'; root: string; text: string }
  | { type: 'end'; root: string; code: number; summary?: RunSummary; error?: string }
  | { type: 'pass'; root: string; summary: RunSummary }
  | {
      type: 'stopping';
      root: string;
      waiting: boolean;
      hunting: boolean;
      after?: StopPoint;
      id?: string;
    }
  | { type: 'error'; root: string; message: string; id?: string };

export type WorkerReport = { root: string; version: string; progress?: Progress };

export type DaemonClientMessage = ({ type: 'report' } & WorkerReport) | { type: 'list' };

export type DaemonMessage = { type: 'workers'; workers: WorkerReport[] };

const RUN_STATUSES: readonly unknown[] = ['running', 'stopping', 'finished', 'stopped', 'failed'];

function isOptional(value: unknown, type: 'string' | 'number' | 'boolean'): boolean {
  return value === undefined || typeof value === type;
}

function isRunningIssue(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value['issue'] === 'number' &&
    isOptional(value['step'], 'string') &&
    isOptional(value['round'], 'number')
  );
}

function isQueuedIssue(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value['issue'] === 'number' &&
    (value['blockedBy'] === undefined ||
      (Array.isArray(value['blockedBy']) &&
        value['blockedBy'].every((blocker) => typeof blocker === 'string')))
  );
}

function isQueue(value: unknown): boolean {
  return (
    value === undefined ||
    (isRecord(value) &&
      Array.isArray(value['issues']) &&
      value['issues'].every(isQueuedIssue) &&
      typeof value['hitLimit'] === 'boolean')
  );
}

function isProgress(value: unknown): boolean {
  return (
    isRecord(value) &&
    RUN_STATUSES.includes(value['status']) &&
    Array.isArray(value['issues']) &&
    value['issues'].every(isRunningIssue) &&
    typeof value['hunting'] === 'boolean' &&
    isOptional(value['hunt'], 'boolean') &&
    isOptional(value['watching'], 'boolean') &&
    isOptional(value['cli'], 'string') &&
    isOptional(value['nextCli'], 'string') &&
    isOptional(value['model'], 'string') &&
    isOptional(value['huntSeverity'], 'string') &&
    (value['waiting'] === undefined ||
      (Array.isArray(value['waiting']) &&
        value['waiting'].every((issue) => typeof issue === 'number'))) &&
    isQueue(value['ready']) &&
    isQueue(value['pending']) &&
    isQueue(value['blocked']) &&
    (value['upgrade'] === undefined ||
      (isRecord(value['upgrade']) && typeof value['upgrade']['to'] === 'string')) &&
    isOptional(value['cancellable'], 'boolean') &&
    isOptional(value['looking'], 'boolean') &&
    isOptional(value['nextLook'], 'string')
  );
}

export function isWorkerReport(value: unknown): value is WorkerReport {
  return (
    isRecord(value) &&
    typeof value['root'] === 'string' &&
    typeof value['version'] === 'string' &&
    (value['progress'] === undefined || isProgress(value['progress']))
  );
}

export function isNewer(candidate: string, current: string): boolean {
  const { core: left, prerelease: leftPrerelease } = parseVersion(candidate);
  const { core: right, prerelease: rightPrerelease } = parseVersion(current);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) {
      return difference > 0;
    }
  }
  return isNewerPrerelease(leftPrerelease, rightPrerelease);
}

function isNewerPrerelease(left: string[], right: string[]): boolean {
  if (left.length === 0 || right.length === 0) {
    return left.length === 0 && right.length > 0;
  }
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const leftPart = left[index];
    const rightPart = right[index];
    if (leftPart === undefined || rightPart === undefined) {
      return rightPart === undefined;
    }
    if (leftPart === rightPart) {
      continue;
    }
    const leftNumeric = /^\d+$/.test(leftPart);
    const rightNumeric = /^\d+$/.test(rightPart);
    if (leftNumeric && rightNumeric) {
      return Number(leftPart) > Number(rightPart);
    }
    if (leftNumeric || rightNumeric) {
      return rightNumeric;
    }
    return leftPart > rightPart;
  }
  return false;
}

function parseVersion(version: string): { core: number[]; prerelease: string[] } {
  const [core = '', ...rest] = version.replace(/\+.*$/, '').split('-');
  return {
    core: core.split('.').map(Number),
    prerelease: rest.length > 0 ? rest.join('-').split('.') : [],
  };
}
