import { createServer, request } from 'node:http';
import { type AddressInfo, createConnection } from 'node:net';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type TestContext } from 'vitest';
import { WebSocket } from 'ws';
import type { Args } from '../src/shared/args.mts';
import type { ClientMessage, Launch, WorkerMessage } from '../src/shared/protocol.mts';
import type { RunControls } from '../src/worker/run.mts';
import { type RunRepo, startWorker } from '../src/worker/serve.mts';
import { tempDir } from './temp-dir.mts';

export type Client = {
  send: (value: ClientMessage) => void;
  next: (match: (value: WorkerMessage) => boolean) => Promise<WorkerMessage>;
  closed: Promise<void>;
  close: () => Promise<void>;
  pause: () => void;
  resume: () => void;
};

const nextTimeoutMs = 30_000;

export async function connect(t: TestContext, socketPath: string): Promise<Client> {
  const stream = createConnection(socketPath);
  const socket = new WebSocket('ws://localhost/', {
    createConnection: () => stream,
  });
  const seen: WorkerMessage[] = [];
  const waiters: (() => void)[] = [];
  socket.on('message', (data) => {
    seen.push(JSON.parse(String(data)) as WorkerMessage);
    for (const waiter of waiters.splice(0)) {
      waiter();
    }
  });
  let isClosed = false;
  const closed = new Promise<void>((resolve) =>
    socket.once('close', () => {
      isClosed = true;
      for (const waiter of waiters.splice(0)) {
        waiter();
      }
      resolve();
    }),
  );
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  t.onTestFinished(async () => {
    await socket.terminate();
  });
  return {
    send: (value) => socket.send(JSON.stringify(value)),
    next: async (match) => {
      const deadline = Date.now() + nextTimeoutMs;
      for (;;) {
        const index = seen.findIndex(match);
        if (index >= 0) {
          return seen.splice(0, index + 1).at(-1)!;
        }
        if (isClosed) {
          throw new Error(`client.next: the connection closed while waiting for ${String(match)}`);
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(
            `client.next timed out after ${nextTimeoutMs} ms waiting for ${String(match)}`,
          );
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, remaining);
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    },
    closed,
    close: () => {
      socket.close();
      return closed;
    },
    pause: () => stream.pause(),
    resume: () => stream.resume(),
  };
}

type Fake = {
  runRepo: RunRepo;
  calls: { root: string; args: Args }[];
  controls: () => RunControls;
  finish: (code?: number) => void;
};

export function fakeRuns(): Fake {
  const calls: { root: string; args: Args }[] = [];
  let controls: RunControls | undefined;
  let finish: (code: number) => void = () => undefined;
  return {
    calls,
    controls: () => controls!,
    finish: (code = 0) => finish(code),
    runRepo: (root, args, given) => {
      calls.push({ root, args });
      controls = given;
      return new Promise((resolve) => {
        finish = resolve;
      });
    },
  };
}

export async function worker(
  t: TestContext,
  fake: Fake,
  version = '2.0.0',
  folder?: string,
  registry?: string,
) {
  const dir = folder === undefined ? await tempDir() : join(await tempDir(), folder);
  await mkdir(dir, { recursive: true });
  const paths = {
    root: '/repo',
    socketPath: join(dir, 'w.sock'),
    lockPath: join(dir, 'w.lock'),
  };
  const started = (await startWorker({
    ...paths,
    version,
    runRepo: fake.runRepo,
    versionCheck: versionCheck(0),
    ...(registry === undefined ? {} : { registry }),
  }))!;
  expect(started).toBeTruthy();
  t.onTestFinished(async () => {
    await started.close();
  });
  return { ...paths, dir, worker: started! };
}

export const runsOf = (value: WorkerMessage) => value.type === 'runs';

export type HttpReply = { status: number; body: string };

export function http(
  socketPath: string,
  method: string,
  body?: string,
  path = '/',
): Promise<HttpReply> {
  return new Promise((resolve, reject) => {
    const sent = request({ socketPath, method, path }, (response) => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => {
        text += chunk;
      });
      response.on('end', () => resolve({ status: response.statusCode ?? 0, body: text }));
    });
    sent.on('error', reject);
    sent.end(body);
  });
}

export function versionCheck(code: number, checked: string[] = []): (version: string) => Launch {
  return (version) => {
    checked.push(version);
    return { command: process.execPath, args: ['-e', `process.exit(${code})`] };
  };
}

export async function fakeRegistry(
  t: TestContext,
  answer: { version: string } | { status: number } | 'silent',
): Promise<{ url: string; asked: () => number }> {
  let asked = 0;
  const server = createServer((_request, response) => {
    asked += 1;
    if (answer === 'silent') {
      return;
    }
    if ('status' in answer) {
      response.writeHead(answer.status).end();
    } else {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ name: 'next-issue', version: answer.version }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.onTestFinished(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/next-issue/latest`, asked: () => asked };
}
