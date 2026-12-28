import { type Cli, CLIS, HUNT_SEVERITIES, type HuntSeverity } from '../shared/config.mts';
import type { Fields } from '../shared/render.mts';
import {
  type RunChildren,
  runChildren,
  stopRunChildren,
  stopRunChildrenAfterTools,
} from '../shared/children.mts';
import { wakeableSleep } from '../shared/durations.mts';
import { type Toggle, onOff } from './switch.mts';
import type { Interrupts } from './interrupt.mts';
import { applyEvent } from './progress.mts';
import {
  going,
  isNewer,
  type Progress,
  STOP_POINTS,
  type StopPoint,
  type Upgrade,
  type WorkerMessage,
} from '../shared/protocol.mts';
import type { RunControls } from './run.mts';

const FORCE_WAIT_MS = 60_000;

export type Run = {
  progress: Progress;
  stop?: StopPoint;
  stoppedByPerson?: boolean;
  upgradeCancelled?: boolean;
  halted?: boolean;
  children: RunChildren;
  wake?: () => void;
  lookNow: AbortController;
  huntBusy?: () => boolean;
  watching: Toggle;
  hunting: Toggle;
  oldCliWork?: OldCliWork;
  given: Given;
  log?: { file: string; runId: string };
};

type Given = { cli?: Cli; huntSeverity?: HuntSeverity };

type OldCliWork = { cli: Cli; issue?: number }[];

export function newRun(progress: Progress): Run {
  return {
    progress,
    children: runChildren(),
    lookNow: new AbortController(),
    watching: onOff(progress.watching === true),
    hunting: onOff(progress.hunting),
    given: { cli: progress.cli, huntSeverity: progress.huntSeverity },
  };
}

export function active(run: Run | undefined): boolean {
  return going(run?.progress);
}

export function endStatus(run: Run): Progress['status'] {
  if (run.progress.error !== undefined) {
    return 'failed';
  }
  return run.stop === undefined ? 'finished' : 'stopped';
}

export function startRefusal(
  run: Run | undefined,
  restart: boolean,
  closing: boolean,
): string | undefined {
  if (restart) {
    return 'the worker is restarting, try again soon';
  }
  if (closing) {
    return 'the worker is shutting down, try again soon';
  }
  if (active(run)) {
    return 'a run is going in this repository already';
  }
  return undefined;
}

export function runsMessage(
  root: string,
  run: Run | undefined,
  id?: string,
  started = false,
): WorkerMessage {
  return {
    type: 'runs',
    runs: run === undefined ? {} : { [root]: run.progress },
    ...(id === undefined ? {} : { id }),
    ...(started ? { started: true } : {}),
  };
}

export function joinRun(
  run: Run,
  given: { watch?: boolean; hunt?: boolean; cli?: Cli; huntSeverity?: HuntSeverity },
  cancelStop = false,
): string | undefined {
  if (run.stoppedByPerson === true && !(cancelStop && run.progress.cancellable === true)) {
    return 'the run is stopping';
  }
  if (given.cli !== undefined && run.progress.cli === undefined) {
    return 'the run has not read its CLI yet, try again soon';
  }
  if (run.stoppedByPerson === true) {
    cancelPersonStop(run);
  }
  if (given.cli !== undefined) {
    run.given.cli = given.cli;
    switchCli(run, given.cli);
  }
  if (given.watch !== undefined) {
    setWatching(run, given.watch);
  }
  if (given.hunt !== undefined || given.huntSeverity !== undefined) {
    setHunting(run, given.hunt ?? run.hunting.on(), given.huntSeverity);
  }
  run.lookNow.abort();
  run.lookNow = new AbortController();
  return undefined;
}

export function stopByPerson(run: Run, point: StopPoint): boolean {
  if (!active(run)) {
    return false;
  }
  run.stoppedByPerson = true;
  const dropped = dropUpgrade(run);
  const requested = requestStop(run, point === 'force' && run.stop === 'force' ? 'now' : point);
  run.progress = { ...run.progress, cancellable: run.stop === 'issue' };
  return requested || dropped;
}

function cancelPersonStop(run: Run): void {
  run.stoppedByPerson = false;
  run.stop = undefined;
  run.progress = { ...run.progress, status: 'running', cancellable: false };
  run.hunting.set(run.hunting.on(), true);
}

function switchCli(run: Run, cli: Cli): void {
  const { nextCli, ...progress } = run.progress;
  if (cli === (nextCli ?? progress.cli)) {
    return;
  }
  const old = run.oldCliWork ?? [];
  const claimedCli = nextCli ?? progress.cli!;
  const added: OldCliWork = progress.issues
    .filter(({ issue }) => !old.some((work) => work.issue === issue))
    .map(({ issue }) => ({ cli: claimedCli, issue }));
  if (progress.hunt === true && !old.some((work) => work.issue === undefined)) {
    added.push({ cli: claimedCli });
  }
  run.oldCliWork = [...old, ...added].filter((work) => work.cli !== cli);
  run.progress = withSettledCli(run, { ...progress, nextCli: cli });
}

function withSettledCli(run: Run, progress: Progress): Progress {
  const old = run.oldCliWork;
  if (old === undefined) {
    return progress;
  }
  const running = new Set(progress.issues.map(({ issue }) => issue));
  const left = old.filter((work) =>
    work.issue === undefined ? progress.hunt === true : running.has(work.issue),
  );
  const { nextCli, ...settled } = progress;
  if (left.length > 0) {
    run.oldCliWork = left;
    return { ...settled, cli: left[0]!.cli, nextCli };
  }
  run.oldCliWork = undefined;
  return { ...settled, cli: nextCli };
}

export function stopPoint(after: unknown): StopPoint | undefined {
  return STOP_POINTS.find((point) => point === (after ?? 'issue'));
}

function earlier(after: StopPoint, than: StopPoint | undefined): boolean {
  return than === undefined || STOP_POINTS.indexOf(after) > STOP_POINTS.indexOf(than);
}

export function requestStop(run: Run | undefined, after: StopPoint): boolean {
  if (run === undefined || !active(run) || !earlier(after, run.stop)) {
    return false;
  }
  run.stop = after;
  run.wake?.();
  if (after === 'now') {
    stopRunChildren(run.children);
  } else if (after === 'force') {
    stopRunChildrenAfterTools(run.children);
    setTimeout(() => requestStop(run, 'now'), FORCE_WAIT_MS).unref();
  }
  run.progress = { ...run.progress, status: 'stopping' };
  return true;
}

function forceEffect({ stop }: Run): StopPoint {
  return stop === 'force' || stop === 'now' ? 'now' : 'force';
}

export function stoppingMessage(
  root: string,
  run: Run,
  point: StopPoint,
  id?: string,
): WorkerMessage {
  const waiting = run.wake !== undefined;
  return {
    type: 'stopping',
    root,
    waiting,
    hunting: run.huntBusy?.() === true,
    ...(point === 'force' ? { after: forceEffect(run) } : {}),
    ...(id === undefined ? {} : { id }),
  };
}

export function requestUpgrade(run: Run, upgrade: Upgrade, everyRun = false): boolean {
  if (
    !active(run) ||
    (!run.watching.on() && (!everyRun || run.upgradeCancelled === true)) ||
    run.stoppedByPerson === true ||
    (run.progress.upgrade !== undefined && !isNewer(upgrade.to, run.progress.upgrade.to))
  ) {
    return false;
  }
  requestStop(run, 'issue');
  run.progress = { ...run.progress, upgrade };
  return true;
}

function dropUpgrade(run: Run | undefined): boolean {
  if (run?.progress.upgrade === undefined) {
    return false;
  }
  run.progress = { ...run.progress, upgrade: undefined };
  return true;
}

export function switchRefusal(run: Run | undefined, on: boolean): string | undefined {
  if (!active(run)) {
    return 'no run is going in this repository';
  }
  return on && run!.stoppedByPerson === true ? 'the run is stopping' : undefined;
}

export function setHunting(run: Run, on: boolean, severity?: HuntSeverity): void {
  if (on) {
    run.watching.set(true);
  }
  const severityChanged = severity !== undefined && severity !== run.progress.huntSeverity;
  run.progress = {
    ...run.progress,
    hunting: on,
    watching: run.watching.on(),
    ...(severity === undefined ? {} : { huntSeverity: severity }),
  };
  run.given.huntSeverity = severity ?? run.given.huntSeverity;
  run.hunting.set(on, on && severityChanged);
}

export function setWatching(run: Run, on: boolean): void {
  if (!on) {
    run.hunting.set(false);
    if (dropUpgrade(run)) {
      run.upgradeCancelled = true;
      run.stop = undefined;
      run.progress = { ...run.progress, status: 'running' };
    }
  }
  run.watching.set(on);
  run.progress = { ...run.progress, watching: on, hunting: run.hunting.on() };
}

function runInterrupts(run: Run): Interrupts {
  return {
    afterIssue: () => run.stop !== undefined,
    afterRound: () => run.stop !== undefined && run.stop !== 'issue',
    sleep: (ms, woken) => {
      return wakeableSleep(run, ms, run.stop !== undefined, woken);
    },
  };
}

function applyConfig(run: Run, record: Fields): void {
  const cli = CLIS.find((cli) => cli === record['cli']);
  if (run.given.cli === undefined && cli !== undefined && run.progress.cli !== undefined) {
    switchCli(run, cli);
  }
  const huntSeverity = HUNT_SEVERITIES.find((severity) => severity === record['huntSeverity']);
  if (run.given.huntSeverity === undefined && huntSeverity !== undefined) {
    run.progress = { ...run.progress, huntSeverity };
  }
}

export function runControls(run: Run, update: (next: Progress) => void): RunControls {
  return {
    interrupts: runInterrupts(run),
    hunting: run.hunting,
    watching: run.watching,
    lookNow: () => run.lookNow.signal,
    claimCli: () => run.given.cli,
    huntSeverity: () => run.given.huntSeverity,
    onEvent: (record) => {
      if (record['kind'] === 'run.start') {
        run.log = { file: String(record['log']), runId: String(record['runId']) };
      }
      if (record['kind'] === 'config.reload') {
        applyConfig(run, record);
      }
      update(withSettledCli(run, applyEvent(run.progress, record)));
    },
    onHunter: (busy) => {
      run.huntBusy = busy;
    },
    endingByPerson: () => {
      if (run.stoppedByPerson !== true) {
        return false;
      }
      update({ ...run.progress, cancellable: false });
      return true;
    },
  };
}
