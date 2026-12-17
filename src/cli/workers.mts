import { createConnection } from 'node:net';
import { WebSocket } from 'ws';
import { isWorkerReport, type WorkerReport } from '../shared/protocol.mts';
import { isRecord } from '../shared/records.mts';
import { ANSWER_TIMEOUT_MS } from '../shared/worker-client.mts';
import { checkSocketPath, daemonPaths } from '../shared/worker-paths.mts';
import { runLines } from './switch-run.mts';

export async function workersText(): Promise<string> {
  const { socketPath } = daemonPaths();
  checkSocketPath(socketPath);
  const workers = await listWorkers(socketPath);
  if (workers.length === 0) {
    return 'no worker is running\n';
  }
  return workers.map(workerText).join('');
}

function workerText({ root, version, progress }: WorkerReport): string {
  const lines = [
    `worker: ${version}`,
    ...(progress === undefined ? ['state: no run'] : runLines(progress)),
  ];
  return `${[root, ...lines.map((line) => `  ${line}`)].join('\n')}\n`;
}

function parseWorkers(text: string): WorkerReport[] | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isRecord(value) || value['type'] !== 'workers' || !Array.isArray(value['workers'])) {
    return undefined;
  }
  return value['workers'].every(isWorkerReport) ? value['workers'] : undefined;
}

function listWorkers(socketPath: string): Promise<WorkerReport[]> {
  return new Promise((resolve, reject) => {
    let opened = false;
    const socket = new WebSocket('ws://localhost/', {
      createConnection: () => createConnection(socketPath),
    });
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new Error('the next-issue daemon did not answer'));
    }, ANSWER_TIMEOUT_MS);
    socket.on('open', () => {
      opened = true;
      socket.send(JSON.stringify({ type: 'list' }));
    });
    socket.on('error', () => undefined);
    socket.on('message', (data) => {
      const workers = parseWorkers(String(data));
      if (workers !== undefined) {
        clearTimeout(timer);
        resolve(workers);
        socket.terminate();
      }
    });
    socket.on('close', () => {
      clearTimeout(timer);
      if (opened) {
        reject(new Error('the next-issue daemon closed the connection'));
      } else {
        resolve([]);
      }
    });
  });
}
