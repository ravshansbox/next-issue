import { mkdir } from 'node:fs/promises';
import { createServer, STATUS_CODES } from 'node:http';
import { constants } from 'node:os';
import { dirname } from 'node:path';
import { type WebSocket, WebSocketServer } from 'ws';
import { lock } from '../shared/lock.mts';
import {
  type DaemonClientMessage,
  type DaemonMessage,
  isWorkerReport,
  type WorkerReport,
} from '../shared/protocol.mts';
import { isRecord } from '../shared/records.mts';
import { render } from '../shared/render.mts';
import { checkSocketPath, daemonPaths } from '../shared/worker-paths.mts';
import { closer, listenInPlace, type Owned, removeOwned, shutdown } from './worker-server.mts';

type DaemonOptions = {
  socketPath: string;
  lockPath: string;
  idleMs?: number;
  lockWaitMs?: number;
};

type Daemon = {
  closed: Promise<number>;
  close: () => Promise<void>;
  release: () => void;
};

const IDLE_MS = 30_000;
const LOCK_WAIT_MS = 0;

function parseDaemonMessage(text: string): DaemonClientMessage | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  if (value['type'] === 'list') {
    return { type: 'list' };
  }
  if (value['type'] !== 'report' || !isWorkerReport(value)) {
    return undefined;
  }
  const { root, version, progress } = value;
  return { type: 'report', root, version, ...(progress === undefined ? {} : { progress }) };
}

export async function startDaemon(options: DaemonOptions): Promise<Daemon | undefined> {
  checkSocketPath(options.socketPath);
  await mkdir(dirname(options.lockPath), { recursive: true, mode: 0o700 });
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
  const server = createServer();
  const sockets = new WebSocketServer({ server });
  const reports = new Map<WebSocket, WorkerReport>();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const { closed, close } = closer(async () => {
    clearTimeout(idleTimer);
    await shutdown(server, sockets, owned);
    return 0;
  });
  const closeWhenIdle = (): void => {
    clearTimeout(idleTimer);
    if (sockets.clients.size === 0) {
      idleTimer = setTimeout(() => void close(), options.idleMs ?? IDLE_MS);
    }
  };

  sockets.on('connection', (socket) => {
    clearTimeout(idleTimer);
    socket.on('close', () => {
      reports.delete(socket);
      closeWhenIdle();
    });
    socket.on('error', () => socket.terminate());
    socket.on('message', (data) => {
      const value = parseDaemonMessage(String(data));
      if (value?.type === 'report') {
        const { type: _type, ...report } = value;
        reports.set(socket, report);
      } else if (value?.type === 'list') {
        const workers = [...reports.values()].sort((left, right) =>
          left.root < right.root ? -1 : left.root > right.root ? 1 : 0,
        );
        const answer: DaemonMessage = { type: 'workers', workers };
        socket.send(JSON.stringify(answer));
      }
    });
  });
  sockets.on('error', () => undefined);
  server.on('request', (_request, response) => {
    response.writeHead(426, { connection: 'close' });
    response.end(STATUS_CODES[426]);
  });

  await listenInPlace(server, sockets, owned);
  closeWhenIdle();
  return { closed, close, release: () => removeOwned(owned) };
}

export async function daemon(): Promise<number> {
  const { socketPath, lockPath } = daemonPaths();
  const started = await startDaemon({ socketPath, lockPath });
  if (started === undefined) {
    process.stderr.write('another daemon is running\n');
    return 1;
  }
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    process.once(signal, () => {
      void started.close().then(() => process.exit(128 + constants.signals[signal]));
    });
  }
  const crash = (): void => {
    try {
      started.release();
    } catch {}
    process.exit(1);
  };
  process.on('uncaughtException', crash);
  process.on('unhandledRejection', crash);
  process.stderr.write(
    render({
      ts: new Date().toISOString(),
      kind: 'daemon.start',
      pid: process.pid,
      socket: socketPath,
    }),
  );
  return started.closed;
}
