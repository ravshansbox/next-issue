import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import type { Clock } from './durations.mts';
import { lockHolder } from './lock.mts';
import {
  type ClientMessage,
  going,
  isNewer,
  type Launch,
  type Progress,
  type WorkerMessage,
} from './protocol.mts';
import { isRecord } from './records.mts';
import { checkSocketPath, workerPaths } from './worker-paths.mts';

export type Connection = {
  version: string;
  runs: Record<string, Progress>;
  send: (message: ClientMessage) => void;
  listen: (listener: (message: WorkerMessage) => void) => void;
  closed: Promise<void>;
  close: () => void;
  end: () => Promise<void>;
};

export const ANSWER_TIMEOUT_MS = 5_000;
const START_TIMEOUT_MS = 120_000;
const HOLDER_GRACE_MS = 2_000;
const POLL_MS = 200;
const UPGRADE_TRIES = 3;
const WALL_CLOCK: Clock = { now: () => Date.now(), sleep: (ms) => delay(ms) };

export const CLOSED = 'the worker closed the connection';

export class SilentWorker extends Error {
  constructor() {
    super('the next-issue worker did not answer');
  }
}

function isEnd(value: Record<string, unknown>): boolean {
  return (
    typeof value['code'] === 'number' &&
    (value['summary'] === undefined || isRecord(value['summary'])) &&
    (value['error'] === undefined || typeof value['error'] === 'string')
  );
}

function isStopping(value: Record<string, unknown>): boolean {
  return typeof value['waiting'] === 'boolean' && typeof value['hunting'] === 'boolean';
}

function isWorkerMessage(value: unknown): value is WorkerMessage {
  if (!isRecord(value) || typeof value['type'] !== 'string') {
    return false;
  }
  if (value['id'] !== undefined && typeof value['id'] !== 'string') {
    return false;
  }
  if (value['type'] === 'hello') {
    return typeof value['version'] === 'string';
  }
  if (value['type'] === 'runs') {
    return isRecord(value['runs']);
  }
  if (typeof value['root'] !== 'string') {
    return false;
  }
  if (value['type'] === 'output') {
    return typeof value['text'] === 'string';
  }
  if (value['type'] === 'end') {
    return isEnd(value);
  }
  if (value['type'] === 'pass') {
    return isRecord(value['summary']);
  }
  if (value['type'] === 'stopping') {
    return isStopping(value);
  }
  return value['type'] !== 'error' || typeof value['message'] === 'string';
}

function parse(text: string): WorkerMessage | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  return isWorkerMessage(value) ? value : undefined;
}

function ownLaunch(): Launch {
  return { command: process.execPath, args: [...process.execArgv, process.argv[1]!, 'serve'] };
}

function open(socketPath: string, version?: string): Promise<Connection> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket('ws://localhost/', {
      createConnection: () => createConnection(socketPath),
    });
    const closed = new Promise<void>((done) => socket.once('close', () => done()));
    const queued: WorkerMessage[] = [];
    let listener: ((message: WorkerMessage) => void) | undefined;
    let workerVersion = '0.0.0';
    let ready = false;
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new SilentWorker());
    }, ANSWER_TIMEOUT_MS);
    const fail = (error: Error): void => {
      if (!ready) {
        clearTimeout(timer);
        reject(error);
      }
    };
    socket.on('error', fail);
    socket.once('close', () => fail(new Error(CLOSED)));
    socket.on('message', (data) => {
      const message = parse(String(data));
      if (message === undefined) {
        return;
      }
      if (ready) {
        if (listener === undefined) {
          queued.push(message);
        } else {
          listener(message);
        }
      } else if (message.type === 'hello') {
        workerVersion = message.version;
      } else if (message.type === 'runs') {
        ready = true;
        clearTimeout(timer);
        if (version !== undefined) {
          socket.send(JSON.stringify({ type: 'hello', version, launch: ownLaunch() }));
        }
        resolve({
          version: workerVersion,
          runs: message.runs,
          send: (value) => socket.send(JSON.stringify(value)),
          listen: (next) => {
            listener = next;
            queued.splice(0).forEach(next);
          },
          closed,
          close: () => socket.terminate(),
          end: () => {
            socket.close();
            return closed;
          },
        });
      }
    });
  });
}

async function tryOpen(socketPath: string, version?: string): Promise<Connection | undefined> {
  try {
    return await open(socketPath, version);
  } catch (error) {
    if (error instanceof SilentWorker) {
      throw error;
    }
    return undefined;
  }
}

async function waitForHolder(
  paths: ReturnType<typeof workerPaths>,
  version: string | undefined,
): Promise<Connection | undefined> {
  const deadline = Date.now() + HOLDER_GRACE_MS;
  for (;;) {
    if ((await lockHolder(paths.lockPath)) === undefined || Date.now() >= deadline) {
      return undefined;
    }
    await delay(POLL_MS);
    const opened = await tryOpen(paths.socketPath, version);
    if (opened !== undefined) {
      return opened;
    }
  }
}

async function waitForStart(
  paths: ReturnType<typeof workerPaths>,
  version: string | undefined,
  exited: () => string | undefined,
  clock: Clock,
): Promise<Connection> {
  const deadline = clock.now() + START_TIMEOUT_MS;
  for (;;) {
    await clock.sleep(POLL_MS);
    const reason = exited();
    const opened = await tryOpen(paths.socketPath, version);
    if (opened !== undefined) {
      return opened;
    }
    if (reason !== undefined) {
      throw new Error(`the next-issue worker exited before it listened: ${reason}`);
    }
    if (clock.now() >= deadline) {
      throw new Error('the next-issue worker did not start (see .next-issue/worker.log)');
    }
  }
}

async function launch(
  root: string,
  version: string | undefined,
  how: Launch,
  clock: Clock = WALL_CLOCK,
): Promise<Connection> {
  const paths = workerPaths(root);
  const held = await waitForHolder(paths, version);
  if (held !== undefined) {
    return held;
  }
  let exited: string | undefined;
  spawnServe(root, how, (reason) => {
    exited ??= reason;
  });
  return waitForStart(paths, version, () => exited, clock);
}

export async function reachWorker(root: string, version: string): Promise<Connection> {
  const { socketPath } = workerPaths(root);
  checkSocketPath(socketPath);
  for (let tries = 1; ; tries += 1) {
    const found =
      (await tryOpen(socketPath, version)) ?? (await launch(root, version, ownLaunch()));
    const busy = Object.values(found.runs).some(going);
    if (!isNewer(version, found.version) || busy || tries >= UPGRADE_TRIES) {
      return found;
    }
    await Promise.race([found.closed, delay(ANSWER_TIMEOUT_MS)]);
    found.close();
  }
}

export function startedRun(
  found: Connection,
  root: string,
  id?: string,
  answersWithId = false,
): Promise<Progress | undefined> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('the worker did not start the run')),
      ANSWER_TIMEOUT_MS,
    );
    const settle = (error?: Error, joined?: Progress): void => {
      clearTimeout(timer);
      if (error === undefined) {
        resolve(joined);
      } else {
        reject(error);
      }
    };
    found.listen((message) => {
      if (
        message.type === 'runs' &&
        going(message.runs[root]) &&
        (answersWithId ? message.id === id : true)
      ) {
        settle(
          undefined,
          answersWithId && message.started !== true ? message.runs[root] : undefined,
        );
      } else if (message.type === 'error' && message.root === root && message.id === id) {
        settle(new Error(message.message));
      }
    });
    void found.closed.then(() => settle(new Error(CLOSED)));
  });
}

export async function resumeOnSuccessor(
  root: string,
  how: Launch,
  args: string[],
  clock?: Clock,
): Promise<void> {
  const { socketPath } = workerPaths(root);
  const found = (await tryOpen(socketPath)) ?? (await launch(root, undefined, how, clock));
  try {
    if (!going(found.runs[root])) {
      found.send({ type: 'start', root, args, resume: true });
      await startedRun(found, root);
    }
  } finally {
    found.close();
  }
}

export function findWorker(root: string, version?: string): Promise<Connection | undefined> {
  const { socketPath } = workerPaths(root);
  checkSocketPath(socketPath);
  return tryOpen(socketPath, version);
}

function exitText(code: number | null, signal: NodeJS.Signals | null): string {
  return signal === null ? `exit code ${code}` : `signal ${signal}`;
}

function spawnServe(root: string, how: Launch, onExit: (reason: string) => void): void {
  const { logPath } = workerPaths(root);
  mkdirSync(dirname(logPath), { recursive: true });
  const log = openSync(logPath, 'a');
  try {
    const child = spawn(how.command, how.args, {
      cwd: root,
      detached: true,
      stdio: ['ignore', log, log],
    });
    child.on('error', (error) => onExit(`the worker failed to start: ${error.message}`));
    child.on('exit', (code, signal) => {
      onExit(`${exitText(code, signal)} (see .next-issue/worker.log)`);
    });
    child.unref();
  } finally {
    closeSync(log);
  }
}
