import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { createConnection } from 'node:net';
import { dirname } from 'node:path';
import { WebSocket } from 'ws';
import { message } from '../shared/errors.mts';
import type { DaemonClientMessage, Launch, Progress } from '../shared/protocol.mts';
import { checkSocketPath, daemonPaths } from '../shared/worker-paths.mts';

export type DaemonLink = {
  report: (progress: Progress | undefined) => void;
  close: () => void;
};

export const DAEMON_RETRY_MS = 2_000;

export function linkToDaemon(options: {
  root: string;
  version: string;
  launch: Launch;
  retryMs: number;
  log: (text: string) => void;
}): DaemonLink {
  const { socketPath, logPath } = daemonPaths();
  try {
    checkSocketPath(socketPath);
  } catch (error) {
    options.log(`the worker does not report to the next-issue daemon: ${message(error)}\n`);
    return { report: () => undefined, close: () => undefined };
  }
  let report: DaemonClientMessage = {
    type: 'report',
    root: options.root,
    version: options.version,
  };
  let socket: WebSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;
  const send = (): void => {
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(report));
    }
  };
  const connect = (): void => {
    let opened = false;
    const next = new WebSocket('ws://localhost/', {
      createConnection: () => createConnection(socketPath),
    });
    socket = next;
    next.on('open', () => {
      opened = true;
      send();
    });
    next.on('error', () => undefined);
    next.on('close', () => {
      if (closed) {
        return;
      }
      if (!opened) {
        try {
          spawnDaemon(options.launch, logPath);
        } catch (error) {
          options.log(`the worker could not start the next-issue daemon: ${message(error)}\n`);
        }
      }
      timer = setTimeout(connect, options.retryMs);
      timer.unref();
    });
  };
  connect();
  return {
    report: (progress) => {
      report = {
        type: 'report',
        root: options.root,
        version: options.version,
        ...(progress === undefined ? {} : { progress }),
      };
      send();
    },
    close: () => {
      closed = true;
      clearTimeout(timer);
      socket?.terminate();
    },
  };
}

function spawnDaemon(how: Launch, logPath: string): void {
  mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
  const log = openSync(logPath, 'a');
  try {
    const child = spawn(how.command, how.args, {
      cwd: dirname(logPath),
      detached: true,
      stdio: ['ignore', log, log],
    });
    child.on('error', () => undefined);
    child.unref();
  } finally {
    closeSync(log);
  }
}
