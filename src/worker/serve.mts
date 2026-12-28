import fs, { appendFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createServer, STATUS_CODES } from 'node:http';
import { constants } from 'node:os';
import { dirname } from 'node:path';
import { WebSocketServer } from 'ws';
import { type Args, givenStartFlags, parseStartArgs } from '../shared/args.mts';
import { childrenEnded, killChildren, stopChildren, withRunChildren } from '../shared/children.mts';
import type { Clock } from '../shared/durations.mts';
import { message } from '../shared/errors.mts';
import { must } from '../shared/exec.mts';
import { lock } from '../shared/lock.mts';
import { startProgress } from './progress.mts';
import {
  type ClientMessage,
  isNewer,
  type Launch,
  type Progress,
  type WorkerMessage,
} from '../shared/protocol.mts';
import { render } from '../shared/render.mts';
import { runRepo, type RunControls } from './run.mts';
import type { RunSummary } from '../shared/summary.mts';
import { packageVersion } from '../shared/version.mts';
import { resumeOnSuccessor } from '../shared/worker-client.mts';
import { DAEMON_RETRY_MS, type DaemonLink, linkToDaemon } from './daemon-link.mts';
import { latestVersion, NPM_LATEST, npxLaunch, npxVersionCheck } from './latest-version.mts';
import { keepLogTrimmed, LOG_CHECK_MS, whileStartingSuccessor } from './worker-log.mts';
import { checkSocketPath, workerPaths } from '../shared/worker-paths.mts';
import {
  active,
  endStatus,
  joinRun,
  newRun,
  requestStop,
  requestUpgrade,
  type Run,
  runControls,
  runsMessage,
  setHunting,
  setWatching,
  startRefusal,
  stopByPerson,
  stoppingMessage,
  stopPoint,
  switchRefusal,
} from './worker-run.mts';
import {
  closer,
  fileId,
  isLaunch,
  listenInPlace,
  type Owned,
  parseMessage,
  type Peer,
  removeOwned,
  send,
  sendAll,
  sendAllSent,
  shutdown,
  stopListening,
  type Worker,
} from './worker-server.mts';

export type RunRepo = (root: string, args: Args, controls: RunControls) => Promise<number>;

type WorkerOptions = {
  root: string;
  socketPath: string;
  lockPath: string;
  version: string;
  runRepo: RunRepo;
  lockWaitMs?: number;
  idleMs?: number;
  endSendMs?: number;
  maxBufferedBytes?: number;
  registry?: string;
  successorLaunch?: (version: string) => Launch;
  successorClock?: Clock;
  npmClock?: Clock;
  versionCheck?: (version: string, root: string) => Launch & { cwd?: string };
  log?: (text: string) => void;
  daemonLaunch?: Launch;
  daemonRetryMs?: number;
  socketCheckMs?: number;
};

const LOCK_WAIT_MS = 5_000;
const IDLE_MS = 30_000;
const END_SEND_MS = 5_000;
const MAX_BUFFERED_BYTES = 8 * 1024 * 1024;
const VERSION_CHECK_MS = 120_000;
const NPM_CHECK_MS = 60 * 60_000;
const SOCKET_CHECK_MS = 60_000;
const SOCKET_SETTLE_MS = 250;

export async function startWorker(options: WorkerOptions): Promise<Worker | undefined> {
  checkSocketPath(options.socketPath);
  await mkdir(dirname(options.lockPath), { recursive: true });
  const held = await lock(options.lockPath, options.lockWaitMs ?? LOCK_WAIT_MS);
  if (held === undefined) {
    return undefined;
  }
  const owned: Owned = {
    socketPath: options.socketPath,
    lockPath: options.lockPath,
    lock: held,
    socket: '',
  };
  let lastRun: Run | undefined;
  let restart: string | undefined;
  let successor: Launch | undefined;
  let closing = false;
  let sendingEnd = false;
  let signalled = false;
  let lostOwnership = false;
  let stopSocketCheck = (): void => undefined;

  const server = createServer();
  const sockets = new WebSocketServer({ server });
  const maxBufferedBytes = options.maxBufferedBytes ?? MAX_BUFFERED_BYTES;
  const endSendMs = options.endSendMs ?? END_SEND_MS;
  const busy = (): boolean => active(lastRun);
  const currentRuns = (id?: string, started = false): WorkerMessage =>
    runsMessage(options.root, lastRun, id, started);
  const log = options.log ?? (() => undefined);
  let daemon: DaemonLink | undefined;
  const broadcast = (): void => {
    sendAll(sockets, currentRuns(), maxBufferedBytes);
    daemon?.report(lastRun?.progress);
  };
  let runLogFailed = false;
  const writeEvent = (
    kind: string,
    fields: Record<string, unknown>,
    intoRunLog: boolean,
    below = '',
  ): void => {
    const time = new Date().toISOString();
    log(`${render({ ts: time, kind, ...fields })}${below}`);
    if (intoRunLog && lastRun?.log !== undefined && !runLogFailed) {
      const record = { ts: time, runId: lastRun.log.runId, kind, ...fields };
      try {
        appendFileSync(lastRun.log.file, `${JSON.stringify(record)}\n`);
      } catch (error) {
        runLogFailed = true;
        log(
          `the run log ${lastRun.log.file} cannot be written (${message(error)}); the run goes on without it\n`,
        );
      }
    }
  };
  const exit = (fields: Record<string, unknown>, below = ''): void =>
    writeEvent('worker.exit', fields, active(lastRun), below);
  const writeWhenUpgradeCancelled = <Result,>(run: Run, change: () => Result): Result => {
    const upgrade = run.progress.upgrade;
    const result = change();
    if (upgrade !== undefined && run.progress.upgrade === undefined) {
      writeEvent('worker.upgrade-cancelled', {}, true);
    }
    return result;
  };

  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const idleMs = options.idleMs ?? IDLE_MS;
  const handOver = (how: Launch, run: Run): Promise<string | undefined> =>
    whileStartingSuccessor(async () => {
      const listening = stopListening(server);
      removeOwned(owned);
      let failure: string | undefined;
      writeEvent('worker.hand-over', { to: restart }, true);
      try {
        await resumeOnSuccessor(options.root, how, resumeArgs(run), options.successorClock);
      } catch (error) {
        const reason = `the worker could not start next-issue ${restart}: ${message(error)}`;
        process.stderr.write(`${reason}\n`);
        run.progress = { ...run.progress, status: 'failed', error: reason };
        broadcast();
        failure = reason;
      }
      await shutdown(server, sockets, owned, listening);
      return failure;
    });

  const { closed, close } = closer(async () => {
    closing = true;
    clearTimeout(idleTimer);
    stopSocketCheck();
    daemon?.close();
    const run = lastRun;
    if (lostOwnership) {
      if (run !== undefined && active(run)) {
        requestStop(run, 'now');
      }
      await shutdown(server, sockets, owned);
      await childrenEnded();
      exit({ reason: 'socket-lost', code: 0 });
      return 0;
    }
    if (successor !== undefined && run !== undefined && upgradedRun(run)) {
      const failure = await handOver(successor, run);
      if (failure !== undefined) {
        exit({ reason: 'hand-over-failed', code: 1, error: failure });
        return 1;
      }
      exit({ reason: 'hand-over', code: 0 });
    } else {
      await shutdown(server, sockets, owned);
      exit(
        restart === undefined
          ? { reason: 'idle', code: 0 }
          : { reason: 'upgrade', code: 0, to: restart },
      );
    }
    return 0;
  });
  const closeWhenIdle = (): void => {
    if ((restart !== undefined || sockets.clients.size === 0) && !busy() && !sendingEnd) {
      void close();
    }
  };
  const startIdleTime = (): void => {
    clearTimeout(idleTimer);
    if (!closing) {
      idleTimer = setTimeout(closeWhenIdle, idleMs);
    }
  };

  const ownsSocket = (): boolean =>
    owned.socket !== '' && fileId(owned.socketPath) === owned.socket;
  const checkOwnership = (): void => {
    if (closing || lostOwnership || ownsSocket()) {
      return;
    }
    lostOwnership = true;
    void close();
  };
  const startSocketCheck = (): void => {
    let watcher: fs.FSWatcher | undefined;
    let settle: ReturnType<typeof setTimeout> | undefined;
    const checkEvent = (): void => {
      checkOwnership();
      if (closing || lostOwnership) {
        return;
      }
      settle ??= setTimeout(() => {
        settle = undefined;
        checkOwnership();
      }, SOCKET_SETTLE_MS);
      settle.unref();
    };
    try {
      watcher = fs.watch(dirname(options.socketPath), checkEvent);
      watcher.on('error', () => {
        watcher?.close();
        watcher = undefined;
      });
      watcher.unref();
    } catch {
      watcher = undefined;
    }
    const timer = setInterval(checkOwnership, options.socketCheckMs ?? SOCKET_CHECK_MS);
    timer.unref();
    const startup = setTimeout(checkOwnership, SOCKET_SETTLE_MS);
    startup.unref();
    stopSocketCheck = () => {
      clearTimeout(startup);
      clearTimeout(settle);
      settle = undefined;
      watcher?.close();
      watcher = undefined;
      clearInterval(timer);
    };
    checkOwnership();
  };

  const upgradeBetweenIssues = (run: Run, everyRun = false): void => {
    if (restart === undefined) {
      return;
    }
    const upgrade = {
      from: options.version,
      to: restart,
      ...(successor === undefined ? {} : { resumes: true }),
    };
    if (requestUpgrade(run, upgrade, everyRun)) {
      writeEvent('worker.upgrade', upgrade, true);
      broadcast();
    }
  };

  const runnable = async (version: string): Promise<boolean> => {
    const check = (options.versionCheck ?? npxVersionCheck)(version, options.root);
    try {
      await must(check.command, check.args, {
        cwd: check.cwd,
        timeoutMs: VERSION_CHECK_MS,
      });
      return true;
    } catch (error) {
      process.stderr.write(
        `the worker stays on next-issue ${options.version}: ${message(error)}\n`,
      );
      return false;
    }
  };

  let npmCheckedAt: number | undefined;
  const npmNow = options.npmClock?.now ?? Date.now;
  const checkLatest = async (run: Run): Promise<void> => {
    npmCheckedAt = npmNow();
    const latest = await latestVersion(options.registry ?? NPM_LATEST);
    if (latest === undefined || !isNewer(latest, restart ?? options.version)) {
      return;
    }
    if (!(await runnable(latest))) {
      return;
    }
    if (!isNewer(latest, restart ?? options.version)) {
      return;
    }
    restart = latest;
    successor = (options.successorLaunch ?? npxLaunch)(latest);
    upgradeBetweenIssues(run, true);
  };

  let latestCheck: Promise<void> | undefined;
  const upgradeToLatest = (run: Run): Promise<void> => {
    latestCheck ??= checkLatest(run).finally(() => {
      latestCheck = undefined;
    });
    return latestCheck;
  };

  const upgradeToLatestAfterAnHour = (run: Run): Promise<void> =>
    npmCheckedAt !== undefined && npmNow() - npmCheckedAt < NPM_CHECK_MS
      ? Promise.resolve()
      : upgradeToLatest(run);

  const joinGoing = (
    socket: Peer,
    refuse: Refuse,
    run: Run,
    argv: string[],
    cancelStop: boolean,
    id?: string,
  ): void => {
    let refusal: string | undefined;
    try {
      refusal = writeWhenUpgradeCancelled(run, () =>
        joinRun(run, givenStartFlags(argv), cancelStop),
      );
    } catch (error) {
      refusal = message(error);
    }
    if (refusal !== undefined) {
      refuse(refusal);
      return;
    }
    broadcast();
    upgradeBetweenIssues(run);
    send(socket, currentRuns(id));
  };

  const start = (
    socket: Peer,
    refuse: Refuse,
    root: string,
    argv: string[],
    resume: boolean,
    cancelStop: boolean,
    id?: string,
  ): void => {
    const going = lastRun;
    if (active(going) && !resume) {
      joinGoing(socket, refuse, going!, argv, cancelStop, id);
      return;
    }
    const refusal = startRefusal(going, restart !== undefined, closing);
    if (refusal !== undefined) {
      if (!resume || restart !== undefined || closing) {
        refuse(refusal);
      }
      return;
    }
    let args: Args;
    try {
      args = parseStartArgs(argv);
    } catch (error) {
      refuse(message(error));
      return;
    }
    const run = newRun({
      ...startProgress(args.hunt),
      watching: args.watch,
      cli: args.cli,
      huntSeverity: args.huntSeverity,
    });
    lastRun = run;
    runLogFailed = false;
    const update = (next: Progress): void => {
      run.progress = next;
      broadcast();
    };
    broadcast();
    if (id !== undefined) {
      send(socket, currentRuns(id, true));
    }
    let summary: RunSummary | undefined;
    withRunChildren(run.children, () =>
      options.runRepo(root, args, {
        ...runControls(run, update),
        beforeClaim: () => upgradeToLatest(run),
        beforeHunt: () => upgradeToLatest(run),
        beforePass: () => upgradeToLatestAfterAnHour(run),
        print: args.watch
          ? async (pass) =>
              sendAll(sockets, { type: 'pass', root, summary: pass }, maxBufferedBytes)
          : undefined,
        output: (text) => {
          process.stderr.write(text);
          sendAll(sockets, { type: 'output', root, text }, maxBufferedBytes);
        },
        ended: (ended) => {
          summary = ended;
          run.halted = ended.issues.some((report) => report.halt === true);
        },
      }),
    )
      .finally(() => {
        closing = true;
        sendingEnd = true;
      })
      .then(
        (code) => {
          update({ ...run.progress, status: endStatus(run) });
          return sendAllSent(
            sockets,
            {
              type: 'end',
              root,
              code,
              ...(summary === undefined ? {} : { summary }),
            },
            endSendMs,
          );
        },
        (error: unknown) => {
          process.stderr.write(`${message(error)}\n`);
          update({ ...run.progress, status: 'failed', error: message(error) });
          return sendAllSent(
            sockets,
            { type: 'end', root, code: 1, error: message(error) },
            endSendMs,
          );
        },
      )
      .finally(() => void close());
  };

  const stop = (socket: Peer, refuse: Refuse, root: string, after: unknown, id?: string) => {
    const point = stopPoint(after);
    if (point === undefined) {
      refuse(`\`stop\` does not take \`--after ${String(after)}\``);
      return;
    }
    const run = lastRun;
    if (run !== undefined && active(run)) {
      send(socket, stoppingMessage(root, run, point, id));
      if (stopByPerson(run, point)) {
        broadcast();
      }
    }
  };

  const toggle = (
    socket: Peer,
    refuse: Refuse,
    on: boolean,
    set: (run: Run, on: boolean) => void,
    id?: string,
  ): void => {
    const run = lastRun;
    const refusal = switchRefusal(run, on);
    if (refusal !== undefined) {
      refuse(refusal);
      return;
    }
    writeWhenUpgradeCancelled(run!, () => set(run!, on));
    broadcast();
    upgradeBetweenIssues(run!);
    send(socket, currentRuns(id));
  };

  const receive = (socket: Peer, value: ClientMessage, refuse: Refuse): void => {
    if (value.type === 'hello') {
      if (typeof value.version !== 'string') {
        throw new Error('a hello message needs its version as a string');
      }
      if (value.launch !== undefined && !isLaunch(value.launch)) {
        throw new Error('a hello message needs its launch as a command and a list of args');
      }
      if (isNewer(value.version, options.version)) {
        if (restart === undefined || isNewer(value.version, restart)) {
          restart = value.version;
          successor = value.launch;
          if (lastRun !== undefined) {
            upgradeBetweenIssues(lastRun);
          }
        }
        closeWhenIdle();
      }
    } else if (value.root !== options.root) {
      refuse(`the worker serves ${options.root} only`);
    } else if (signalled && (value.type === 'start' || value.type === 'stop')) {
      refuse('the worker is stopping');
    } else if (value.type === 'start') {
      start(
        socket,
        refuse,
        value.root,
        value.args ?? [],
        value.resume === true,
        value.cancelStop === true,
        value.id,
      );
    } else if (value.type === 'stop') {
      stop(socket, refuse, value.root, value.after, value.id);
    } else if (value.type === 'hunt') {
      toggle(socket, refuse, value.on, (run, on) => setHunting(run, on, value.severity), value.id);
    } else if (value.type === 'watch') {
      toggle(socket, refuse, value.on, setWatching, value.id);
    }
  };

  sockets.on('connection', (socket) => {
    send(socket, { type: 'hello', version: options.version });
    send(socket, currentRuns());
    socket.on('close', () => {
      if (restart === undefined && sockets.clients.size === 0) {
        startIdleTime();
      } else {
        closeWhenIdle();
      }
    });
    socket.on('error', () => socket.terminate());
    socket.on('message', (data) => {
      const value = parseMessage(String(data));
      if (value === undefined) {
        return;
      }
      const refuse = refuser(socket, value, options.root);
      try {
        receive(socket, value, refuse);
      } catch (error) {
        refuse(message(error));
      }
    });
  });

  server.on('request', (_request, response) => {
    response.writeHead(426, { connection: 'close' });
    response.end(STATUS_CODES[426]);
  });

  sockets.on('error', (error) => {
    log(render({ ts: new Date().toISOString(), kind: 'worker.error', error: message(error) }));
  });
  await listenInPlace(server, sockets, owned);
  startIdleTime();
  if (options.daemonLaunch !== undefined) {
    daemon = linkToDaemon({
      root: options.root,
      version: options.version,
      launch: options.daemonLaunch,
      retryMs: options.daemonRetryMs ?? DAEMON_RETRY_MS,
      log,
    });
  }
  startSocketCheck();
  return {
    closed,
    close,
    release: () => removeOwned(owned),
    exit,
    signalled: () => {
      signalled = true;
      if (lastRun?.progress.cancellable === true) {
        lastRun.progress = { ...lastRun.progress, cancellable: false };
        broadcast();
      }
    },
  };
}

type Refuse = (text: string) => void;

function upgradedRun(run: Run): boolean {
  return (
    run.progress.upgrade !== undefined && run.progress.status === 'stopped' && run.halted !== true
  );
}

function resumeArgs(run: Run): string[] {
  const { cli, huntSeverity } = run.given;
  return [
    '--watch',
    run.progress.watching === true ? 'on' : 'off',
    '--hunt',
    run.progress.hunting ? 'on' : 'off',
    ...(cli === undefined ? [] : ['--cli', cli]),
    ...(huntSeverity === undefined ? [] : ['--hunt-severity', huntSeverity]),
  ];
}

function refuser(socket: Peer, value: ClientMessage, served: string): Refuse {
  const root = value.type === 'hello' ? served : value.root;
  const id = 'id' in value ? value.id : undefined;
  return (text) =>
    send(socket, { type: 'error', root, message: text, ...(id === undefined ? {} : { id }) });
}

export async function serve(
  root: string,
  logCheckMs = LOG_CHECK_MS,
  stopGraceMs?: number,
  daemonLaunch?: Launch,
): Promise<number> {
  const { logPath, ...paths } = workerPaths(root);
  const version = await packageVersion();
  const worker = await startWorker({
    root,
    ...paths,
    version,
    runRepo,
    log: (text) => process.stderr.write(text),
    ...(daemonLaunch === undefined ? {} : { daemonLaunch }),
  });
  if (worker === undefined) {
    process.stderr.write('another worker is running\n');
    return 1;
  }
  const stopTrimming = keepLogTrimmed(logPath, logCheckMs);
  const end = (signal: NodeJS.Signals): void => {
    process.off('SIGTERM', onTerminate);
    process.off('SIGINT', onInterrupt);
    process.off('SIGHUP', onHangUp);
    worker.signalled();
    stopChildren(
      signal,
      () => {
        worker.exit({ reason: signal, code: 128 + constants.signals[signal] });
        worker.release();
      },
      stopGraceMs,
    );
  };
  const onTerminate = (): void => end('SIGTERM');
  const onInterrupt = (): void => end('SIGINT');
  const onHangUp = (): void => end('SIGHUP');
  process.on('SIGTERM', onTerminate);
  process.on('SIGINT', onInterrupt);
  process.on('SIGHUP', onHangUp);
  const crash = (error: unknown): void => {
    const stack = error instanceof Error && error.stack !== undefined ? `${error.stack}\n` : '';
    worker.exit({ reason: 'crash', code: 1, error: message(error) }, stack);
    killChildren();
    try {
      worker.release();
    } catch (releaseError) {
      process.stderr.write(`${message(releaseError)}\n`);
    }
    process.exit(1);
  };
  process.on('uncaughtException', crash);
  process.on('unhandledRejection', crash);
  process.stderr.write(
    render({
      ts: new Date().toISOString(),
      kind: 'worker.start',
      version,
      pid: process.pid,
      socket: paths.socketPath,
    }),
  );
  const code = await worker.closed;
  stopTrimming();
  return code;
}
