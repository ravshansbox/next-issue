import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs, { closeSync, existsSync, openSync, statSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import {
  link,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createServer as createHttpServer } from 'node:http';
import { createConnection, Server } from 'node:net';
import { dirname, join } from 'node:path';
import { expect, vi, type TestContext, test } from 'vitest';
import { killChildren, onStop } from '../src/shared/children.mts';
import type { Clock } from '../src/shared/durations.mts';
import { hasCode } from '../src/shared/errors.mts';
import { run, type RunResult } from '../src/shared/exec.mts';
import { runIssues } from '../src/worker/loop.mts';
import { Recorder } from '../src/worker/observe.mts';
import type { WorkerMessage } from '../src/shared/protocol.mts';
import { lock, lockHolder, processStart } from '../src/shared/lock.mts';
import { startWorker } from '../src/worker/serve.mts';
import { watchIssues } from '../src/worker/watch.mts';
import type { RunSummary } from '../src/shared/summary.mts';
import { daemonPaths, workerPaths } from '../src/shared/worker-paths.mts';
import { WebSocket, WebSocketServer } from 'ws';
import { fakeClock } from './fake-clock.mts';
import { fullDisk } from './full-disk.mts';
import { sleep, until } from './helpers.mts';
import { issue, report } from './loop-harness.mts';
import { tempDir } from './temp-dir.mts';
import { stopWorker } from './worker-process.mts';
import {
  type Client,
  connect,
  fakeRegistry,
  fakeRuns,
  http,
  runsOf,
  versionCheck,
  worker,
} from './worker-harness.mts';

const SERVE = new URL('../src/worker/serve.mts', import.meta.url).href;
const SUCCESSOR = new URL('successor-worker.mts', import.meta.url).pathname;

test('a client that connects gets the worker version and the runs', async (t) => {
  const fake = fakeRuns();
  const { socketPath } = await worker(t, fake);
  const client = await connect(t, socketPath);
  expect(await client.next((value) => value.type === 'hello')).toStrictEqual({
    type: 'hello',
    version: '2.0.0',
  });
  expect(await client.next(runsOf)).toStrictEqual({ type: 'runs', runs: {} });
});

for (const folder of ['My Проекты app', 'a#b?c:d']) {
  test(`a client that connects to a worker in a folder named ${folder} gets the runs`, async (t) => {
    const fake = fakeRuns();
    const { socketPath } = await worker(t, fake, '2.0.0', folder);
    const client = await connect(t, socketPath);
    expect(await client.next(runsOf)).toStrictEqual({ type: 'runs', runs: {} });
  });
}

test('a user who starts the worker is the only user who can open its socket file', async (t) => {
  const { socketPath } = await worker(t, fakeRuns());
  expect((await stat(socketPath)).mode & 0o777).toBe(0o600);
});

test('a worker that starts under an open umask never leaves its socket file open to others', async (t) => {
  const before = process.umask(0);
  t.onTestFinished(async () => {
    await process.umask(before);
  });
  const modes: number[] = [];
  const listen = Server.prototype.listen;
  vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
    this: Server,
    ...args: unknown[]
  ) {
    const result = listen.apply(this, args as Parameters<typeof listen>);
    if (typeof args[0] === 'string') {
      modes.push(statSync(args[0]).mode & 0o777);
    }
    return result;
  } as never);
  await worker(t, fakeRuns());
  expect(modes).toStrictEqual([0o600]);
  expect(process.umask(0)).toBe(0);
});

test('a client that starts a run sees the run going in every client', async (t) => {
  const fake = fakeRuns();
  const { socketPath } = await worker(t, fake);
  const starter = await connect(t, socketPath);
  const watcher = await connect(t, socketPath);
  await watcher.next(runsOf);
  starter.send({ type: 'start', root: '/repo' });
  await watcher.next((value) => value.type === 'runs' && value.runs['/repo']?.status === 'running');
  expect(fake.calls[0]!.root).toBe('/repo');
  fake.finish();
  await watcher.next(
    (value) => value.type === 'runs' && value.runs['/repo']?.status === 'finished',
  );
});

test('a client that starts a second run in the same repository gets the going run with the id of its start and no second run', async (t) => {
  const fake = fakeRuns();
  const { socketPath } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo' });
  client.send({ type: 'start', root: '/repo', id: 'again' });
  const answer = await client.next((value) => value.type === 'runs' && value.id === 'again');
  expect(answer.type === 'runs' && answer.runs['/repo']?.status).toBe('running');
  expect(fake.calls.length).toBe(1);
});

test('a client that starts a run with --hunt on gets a run that hunts and watches', async (t) => {
  const fake = fakeRuns();
  const { socketPath } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo', args: ['--hunt', 'on'] });
  await client.next((value) => value.type === 'runs' && value.runs['/repo'] !== undefined);
  expect(fake.calls[0]!.args.hunt).toBe(true);
  expect(fake.calls[0]!.args.watch).toBe(true);
});

test('a client sees in the progress of each run whether it watches for new issues', async (t) => {
  for (const [args, watching] of [
    [['--watch', 'on'], true],
    [['--watch', 'off'], false],
    [[], true],
  ] as const) {
    const { socketPath } = await worker(t, fakeRuns());
    const client = await connect(t, socketPath);
    client.send({ type: 'start', root: '/repo', args: [...args] });
    const runs = await client.next(
      (value) => value.type === 'runs' && value.runs['/repo'] !== undefined,
    );
    expect(runs.type === 'runs' && runs.runs['/repo']!.watching).toBe(watching);
  }
});

const huntingIs = (on: boolean) => (value: WorkerMessage) =>
  value.type === 'runs' && value.runs['/repo']?.hunting === on;

test('a client that switches hunting off and on during a run with --hunt sees the run keep its issues and the hunting field follow, with no restart', async (t) => {
  const fake = fakeRuns();
  const { socketPath } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo', args: ['--hunt', 'on'] });
  await client.next(huntingIs(true));
  const controls = fake.controls();
  expect(controls.hunting?.on()).toBe(true);
  client.send({ type: 'hunt', root: '/repo', on: false });
  const off = await client.next(huntingIs(false));
  expect(controls.hunting?.on()).toBe(false);
  expect(off.type === 'runs' && off.runs['/repo']!.status).toBe('running');
  const changed = controls.hunting!.changed();
  client.send({ type: 'hunt', root: '/repo', on: true });
  await client.next(huntingIs(true));
  expect(changed.aborted).toBe(true);
  expect(controls.hunting?.on()).toBe(true);
  expect(fake.calls.length).toBe(1);
  expect(controls.interrupts.afterIssue()).toBe(false);
});

test('a client that starts a run with --watch alone sees hunting off, and can switch it on', async (t) => {
  const fake = fakeRuns();
  const { socketPath } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo', args: ['--watch', 'on'] });
  await client.next(huntingIs(false));
  expect(fake.controls().hunting?.on()).toBe(false);
  client.send({ type: 'hunt', root: '/repo', on: true });
  await client.next(huntingIs(true));
  expect(fake.controls().hunting?.on()).toBe(true);
});

test('a client that switches hunting on for a run that does not watch sees the run watch and hunt, with no restart', async (t) => {
  const fake = fakeRuns();
  const { socketPath } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo', args: [] });
  await client.next(huntingIs(false));
  client.send({ type: 'hunt', root: '/repo', on: true });
  const on = await client.next(huntingIs(true));
  expect(on.type === 'runs' && on.runs['/repo']!.watching).toBe(true);
  expect(fake.controls().hunting?.on()).toBe(true);
  expect(fake.controls().watching?.on()).toBe(true);
  expect(fake.calls.length).toBe(1);
});

const watchingIs = (on: boolean) => (value: WorkerMessage) =>
  value.type === 'runs' && value.runs['/repo']?.watching === on;

test('a client that starts a run with --watch off gets a run that neither watches nor hunts, and can switch watching on and off with no restart', async (t) => {
  const fake = fakeRuns();
  const { socketPath } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo', args: ['--watch', 'off'] });
  const started = await client.next(watchingIs(false));
  expect(started.type === 'runs' && started.runs['/repo']!.hunting).toBe(false);
  const controls = fake.controls();
  expect(controls.watching?.on()).toBe(false);
  client.send({ type: 'watch', root: '/repo', on: true });
  const on = await client.next(watchingIs(true));
  expect(controls.watching?.on()).toBe(true);
  expect(on.type === 'runs' && on.runs['/repo']!.status).toBe('running');
  const changed = controls.watching!.changed();
  client.send({ type: 'watch', root: '/repo', on: false });
  await client.next(watchingIs(false));
  expect(changed.aborted).toBe(true);
  expect(controls.watching?.on()).toBe(false);
  expect(fake.calls.length).toBe(1);
  expect(controls.interrupts.afterIssue()).toBe(false);
});

test('a client that switches watching off for a run that hunts sees hunting turn off too', async (t) => {
  const fake = fakeRuns();
  const { socketPath } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo', args: ['--hunt', 'on'] });
  await client.next(huntingIs(true));
  client.send({ type: 'watch', root: '/repo', on: false });
  const off = await client.next(watchingIs(false));
  expect(off.type === 'runs' && off.runs['/repo']!.hunting).toBe(false);
  expect(fake.controls().hunting?.on()).toBe(false);
  expect(fake.controls().watching?.on()).toBe(false);
});

test('a client that switches watching with no run going gets an error and no run starts', async (t) => {
  const fake = fakeRuns();
  const { socketPath } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'watch', root: '/repo', on: true });
  expect(await client.next((value) => value.type === 'error')).toStrictEqual({
    type: 'error',
    root: '/repo',
    message: 'no run is going in this repository',
  });
  expect(fake.calls.length).toBe(0);
});

test('a client whose requests carry an id gets each refusal back with the id of the request it answers', async (t) => {
  const fake = fakeRuns();
  const { socketPath } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'hunt', root: '/repo', on: true, id: 'hunt-1' });
  client.send({ type: 'start', root: '/repo', args: ['--once'], id: 'start-1' });
  client.send({ type: 'stop', root: '/repo', after: 'later' as never, id: 'stop-1' });
  const errors: WorkerMessage[] = [];
  for (let count = 0; count < 3; count += 1) {
    errors.push(await client.next((value) => value.type === 'error'));
  }
  expect(errors).toStrictEqual([
    { type: 'error', root: '/repo', message: 'no run is going in this repository', id: 'hunt-1' },
    { type: 'error', root: '/repo', message: 'Unknown argument: `--once`', id: 'start-1' },
    { type: 'error', root: '/repo', message: '`stop` does not take `--after later`', id: 'stop-1' },
  ]);
});

test('a client that starts a run with a command or a flag that start does not take gets an error and no run starts', async (t) => {
  const fake = fakeRuns();
  const { socketPath } = await worker(t, fake);
  const client = await connect(t, socketPath);
  for (const [args, message] of [
    [['init'], '`start` does not take `init`'],
    [['start'], '`start` does not take `start`'],
    [['--help'], '`start` does not take `--help`'],
    [['--version'], '`start` does not take `--version`'],
  ] as const) {
    client.send({ type: 'start', root: '/repo', args: [...args] });
    expect(await client.next((value) => value.type === 'error')).toStrictEqual({
      type: 'error',
      root: '/repo',
      message,
    });
  }
  expect(fake.calls.length).toBe(0);
});

async function startedRun(t: TestContext, fake = fakeRuns()) {
  const { socketPath } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo' });
  await client.next((value) => value.type === 'runs' && value.runs['/repo'] !== undefined);
  return { fake, client, socketPath };
}

const stopping = (value: WorkerMessage) =>
  value.type === 'runs' && value.runs['/repo']?.status === 'stopping';

const stoppedRun = (value: WorkerMessage) =>
  value.type === 'runs' && value.runs['/repo']?.status === 'stopped';

const AFTER = { type: 'stop', root: '/other', id: 'after' } as const;

const AFTER_ERROR = {
  type: 'error',
  root: '/other',
  message: 'the worker serves /repo only',
  id: 'after',
};

test('a client that stops a run with no point sees it claim nothing new, finish its issues and end as stopped', async (t) => {
  const { fake, client } = await startedRun(t);
  const controls = fake.controls();
  const asleep = controls.interrupts.sleep(60_000);
  client.send({ type: 'stop', root: '/repo' });
  await client.next(stopping);
  expect(controls.interrupts.afterIssue()).toBe(true);
  expect(controls.interrupts.afterRound()).toBe(false);
  expect(await asleep).toBe(false);
  fake.finish();
  await client.next(stoppedRun);
});

test('a client that stops a run whose read of the open issues then fails sees the run end as failed with the error', async (t) => {
  const { fake, client } = await startedRun(t);
  client.send({ type: 'stop', root: '/repo' });
  await client.next(stopping);
  fake.controls().onEvent!({
    kind: 'issues.fail',
    error: 'gh failed',
    ts: '2026-11-02T10:00:00.000Z',
  });
  fake.finish(1);
  const ended = await client.next(
    (value) => value.type === 'runs' && value.runs['/repo']?.status !== 'stopping',
  );
  expect(ended.type === 'runs' && ended.runs['/repo']?.status).toBe('failed');
  expect(ended.type === 'runs' && ended.runs['/repo']?.error).toBe('gh failed');
});

test('a client that stops a run after the round sees each issue stop after its round and the run end as stopped', async (t) => {
  const { fake, client } = await startedRun(t);
  const controls = fake.controls();
  client.send({ type: 'stop', root: '/repo', after: 'round' });
  await client.next(stopping);
  expect(controls.interrupts.afterIssue()).toBe(true);
  expect(controls.interrupts.afterRound()).toBe(true);
  fake.finish();
  await client.next(stoppedRun);
});

test('a client that asks for an earlier stop point gets it, and a later one changes nothing', async (t) => {
  const { fake, client } = await startedRun(t);
  const controls = fake.controls();
  client.send({ type: 'stop', root: '/repo', after: 'issue' });
  await client.next(stopping);
  expect(controls.interrupts.afterRound()).toBe(false);
  client.send({ type: 'stop', root: '/repo', after: 'round' });
  for (let left = 100; left > 0 && !controls.interrupts.afterRound(); left -= 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  expect(controls.interrupts.afterRound()).toBe(true);
  client.send({ type: 'stop', root: '/repo', after: 'issue' });
  client.send({ type: 'stop', root: '/repo' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(controls.interrupts.afterRound()).toBe(true);
});

test('a client that stops a run now sees its agents and commands stop at once while the worker keeps answering', async (t) => {
  const fake = fakeRuns();
  let agentStopped = false;
  let command: Promise<RunResult> | undefined;
  let later: Promise<unknown> | undefined;
  const runRepo: typeof fake.runRepo = (root, args, controls) => {
    onStop(() => {
      agentStopped = true;
    });
    command = run(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)']);
    later = command.then(() =>
      run(process.execPath, ['-e', '']).then(
        () => 'ran',
        (error: unknown) => (error as Error).message,
      ),
    );
    return fake.runRepo(root, args, controls);
  };
  const outside = run(process.execPath, ['-e', 'setTimeout(() => {}, 500)']);
  const { client, socketPath } = await startedRun(t, { ...fake, runRepo });
  client.send({ type: 'stop', root: '/repo', after: 'now' });
  await client.next(stopping);
  expect((await command!).code).not.toBe(0);
  expect(agentStopped).toBe(true);
  expect(await later).toBe('The run stopped.');
  expect(fake.controls().interrupts.afterRound()).toBe(true);
  expect((await outside).code).toBe(0);
  const another = await connect(t, socketPath);
  await another.next((value) => value.type === 'hello');
  fake.finish();
  await client.next(stoppedRun);
});

test('a client that stops a run with an unknown point gets an error and the run goes on', async (t) => {
  const { fake, client } = await startedRun(t);
  client.send({ type: 'stop', root: '/repo', after: 'tool' } as never);
  expect(await client.next((value) => value.type === 'error')).toStrictEqual({
    type: 'error',
    root: '/repo',
    message: '`stop` does not take `--after tool`',
  });
  expect(fake.controls().interrupts.afterIssue()).toBe(false);
});

test('a client that sends start, stop or hunt for another repository gets an error and no run starts or stops', async (t) => {
  const fake = fakeRuns();
  const { socketPath } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo' });
  await client.next((value) => value.type === 'runs' && value.runs['/repo'] !== undefined);
  for (const value of [
    { type: 'start', root: '/repo/' },
    { type: 'stop', root: '/other', after: 'now' },
    { type: 'hunt', root: '/other', on: true },
  ] as const) {
    client.send(value);
    expect(await client.next((reply) => reply.type === 'error')).toStrictEqual({
      type: 'error',
      root: value.root,
      message: 'the worker serves /repo only',
    });
  }
  expect(fake.calls.length).toBe(1);
  expect(fake.controls().interrupts.afterIssue()).toBe(false);
});

test('a client that sends a malformed message gets no reply, no run starts and the worker keeps answering', async (t) => {
  const fake = fakeRuns();
  const { socketPath } = await worker(t, fake);
  const client = await connect(t, socketPath);
  for (const value of [
    null,
    42,
    [],
    {},
    { type: 5 },
    { type: 'start' },
    { type: 'start', root: 5 },
    { type: 'start', root: '/repo', args: '--hunt' },
    { type: 'start', root: '/repo', args: [1] },
    { type: 'stop' },
    { type: 'stop', root: '/repo', id: 5 },
    { type: 'hunt', root: '/repo' },
    { type: 'hunt', root: '/repo', on: 'yes' },
    { type: 'watch', root: '/repo' },
    { type: 'watch', root: '/repo', on: 'yes' },
  ]) {
    client.send(value as never);
  }
  client.send(AFTER);
  expect(await client.next((value) => value.type === 'error')).toStrictEqual(AFTER_ERROR);
  expect(fake.calls.length).toBe(0);
  const another = await connect(t, socketPath);
  expect(await another.next(runsOf)).toStrictEqual({ type: 'runs', runs: {} });
});

test('a client that sends an unknown message gets no reply, and the worker keeps answering', async (t) => {
  const { socketPath } = await worker(t, fakeRuns());
  const client = await connect(t, socketPath);
  client.send({ type: 'unknown', root: '/repo' } as never);
  client.send(AFTER);
  expect(
    await client.next((value) => value.type !== 'hello' && value.type !== 'runs'),
  ).toStrictEqual(AFTER_ERROR);
});

async function sendMalformedFrame(socketPath: string): Promise<void> {
  const raw = createConnection(socketPath);
  const closed = new Promise<void>((resolve) => raw.on('close', () => resolve()));
  raw.on('error', () => {});
  raw.once('connect', () => {
    raw.write(
      'GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n',
    );
  });
  raw.once('data', () => {
    raw.write(Buffer.from([0x81, 0x02, 0x68, 0x69]));
  });
  await closed;
}

test('a client that sends a malformed frame loses its connection while the worker keeps its run going and answers other clients', async (t) => {
  const { fake, socketPath } = await startedRun(t);
  await sendMalformedFrame(socketPath);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const another = await connect(t, socketPath);
  const runs = await another.next(runsOf);
  expect(runs.type === 'runs' && runs.runs['/repo']?.status).toBe('running');
  expect(fake.controls().interrupts.afterIssue()).toBe(false);
});

test('a client that sends a hello with no version or a version that is not a string gets an error that names the version', async (t) => {
  const { socketPath } = await worker(t, fakeRuns());
  const client = await connect(t, socketPath);
  for (const hello of [{ type: 'hello' }, { type: 'hello', version: 5 }]) {
    client.send(hello as never);
    const reply = await client.next((value) => value.type === 'error');
    expect(reply).toStrictEqual({
      type: 'error',
      root: '/repo',
      message: 'a hello message needs its version as a string',
    });
  }
});

test('a second worker does not start while the first one holds the lock', async (t) => {
  const fake = fakeRuns();
  const { socketPath, lockPath } = await worker(t, fake);
  expect(
    await startWorker({
      root: '/repo',
      socketPath,
      lockPath,
      version: '2.0.0',
      runRepo: fake.runRepo,
      lockWaitMs: 0,
    }),
  ).toBe(undefined);
});

test('a worker takes over a lock that holds only the process id of a live process', async (t) => {
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  const lockPath = join(dir, 'w.lock');
  const other = spawn('sleep', ['30']);
  t.onTestFinished(async () => {
    await other.kill('SIGKILL');
  });
  await writeFile(lockPath, `${other.pid}\n`);
  const started = (await startWorker({
    root: '/repo',
    socketPath,
    lockPath,
    version: '2.0.0',
    runRepo: fakeRuns().runRepo,
    lockWaitMs: 0,
  }))!;
  expect(started).toBeTruthy();
  t.onTestFinished(async () => {
    await started.close();
  });
  await connect(t, socketPath);
});

test('a worker started while the last one closes takes the lock once it is released', async (t) => {
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  const lockPath = join(dir, 'w.lock');
  await writeFile(lockPath, `${process.pid} ${await processStart(process.pid)}\n`);
  setTimeout(() => void rm(lockPath, { force: true }), 100);
  const started = (await startWorker({
    root: '/repo',
    socketPath,
    lockPath,
    version: '2.0.0',
    runRepo: fakeRuns().runRepo,
  }))!;
  expect(started).toBeTruthy();
  t.onTestFinished(async () => {
    await started.close();
  });
  await connect(t, socketPath);
});

test('a worker that no client connects to closes and removes its socket and lock', async () => {
  const dir = await tempDir();
  const started = (await startWorker({
    root: '/repo',
    socketPath: join(dir, 'w.sock'),
    lockPath: join(dir, 'w.lock'),
    version: '2.0.0',
    runRepo: fakeRuns().runRepo,
    idleMs: 50,
  }))!;
  expect(started).toBeTruthy();
  await started.closed;
  expect(await readdir(dir)).toStrictEqual([]);
});

test('a worker that no client connects to writes worker.exit with reason idle and code 0 when it closes', async () => {
  const dir = await tempDir();
  let log = '';
  const started = (await startWorker({
    root: '/repo',
    socketPath: join(dir, 'w.sock'),
    lockPath: join(dir, 'w.lock'),
    version: '2.0.0',
    runRepo: fakeRuns().runRepo,
    idleMs: 50,
    log: (text) => (log += text),
  }))!;
  expect(started).toBeTruthy();
  await started.closed;
  expect(log).toMatch(/^\d\d:\d\d:\d\d worker\.exit reason=idle code=0\n$/m);
});

test('a worker that closes for a newer client writes worker.exit with reason upgrade, code 0 and the newer version', async (t) => {
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  let log = '';
  const started = (await startWorker({
    root: '/repo',
    socketPath,
    lockPath: join(dir, 'w.lock'),
    version: '2.0.0',
    runRepo: fakeRuns().runRepo,
    idleMs: 120_000,
    log: (text) => (log += text),
  }))!;
  expect(started).toBeTruthy();
  const client = await connect(t, socketPath);
  client.send({ type: 'hello', version: '2.1.0' });
  await started.closed;
  expect(log).toMatch(/^\d\d:\d\d:\d\d worker\.exit reason=upgrade code=0 to=2\.1\.0\n$/m);
});

test('a client that sends an HTTP request to the worker gets 426 Upgrade Required and no next-issue answer', async (t) => {
  const { socketPath } = await worker(t, fakeRuns());
  expect(await http(socketPath, 'GET')).toStrictEqual({ status: 426, body: 'Upgrade Required' });
  expect(
    await http(socketPath, 'POST', JSON.stringify({ type: 'start', root: '/repo' })),
  ).toStrictEqual({
    status: 426,
    body: 'Upgrade Required',
  });
});

test('a worker that gets HTTP requests and no client connection closes after the idle time', async () => {
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  const started = (await startWorker({
    root: '/repo',
    socketPath,
    lockPath: join(dir, 'w.lock'),
    version: '2.0.0',
    runRepo: fakeRuns().runRepo,
    idleMs: 200,
  }))!;
  expect(started).toBeTruthy();
  let closed = false;
  void started.closed.then(() => {
    closed = true;
  });
  for (let count = 0; count < 20 && !closed; count += 1) {
    await http(socketPath, 'GET').catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect(closed).toBe(true);
  expect(await readdir(dir)).toStrictEqual([]);
});

test('a worker takes over the lock and the socket file that a dead worker left', async (t) => {
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  const lockPath = join(dir, 'w.lock');
  await writeFile(lockPath, '999999999\n');
  await writeFile(socketPath, '');
  const started = (await startWorker({
    root: '/repo',
    socketPath,
    lockPath,
    version: '2.0.0',
    runRepo: fakeRuns().runRepo,
  }))!;
  expect(started).toBeTruthy();
  t.onTestFinished(async () => {
    await started.close();
  });
  await connect(t, socketPath);
});

async function startTogetherInProcess(
  t: TestContext,
  dir: string,
  count: number,
): Promise<PromiseSettledResult<unknown>[]> {
  const results = await Promise.allSettled(
    Array.from({ length: count }, () =>
      startWorker({
        root: '/repo',
        socketPath: join(dir, 'w.sock'),
        lockPath: join(dir, 'w.lock'),
        version: '2.0.0',
        runRepo: fakeRuns().runRepo,
        lockWaitMs: 0,
      }),
    ),
  );
  t.onTestFinished(async () => {
    await Promise.all(
      results.map((result) => (result.status === 'fulfilled' ? result.value?.close() : undefined)),
    );
  });
  return results;
}

function outcomes(results: PromiseSettledResult<unknown>[]): string[] {
  return results
    .map((result) =>
      result.status === 'rejected'
        ? `failed: ${String(result.reason)}`
        : result.value === undefined
          ? 'refused'
          : 'started',
    )
    .sort();
}

test('workers that start together while a dead worker left its lock end with one worker that listens', async (t) => {
  const dir = await tempDir();
  await writeFile(join(dir, 'w.lock'), '999999999 Thu Jan  1 00:00:00 1970\n');
  const results = await startTogetherInProcess(t, dir, 8);
  expect(outcomes(results)).toStrictEqual([...Array(7).fill('refused'), 'started']);
  await connect(t, join(dir, 'w.sock'));
});

test('workers that start together with no lock file end with one worker that listens', async (t) => {
  const dir = await tempDir();
  const results = await startTogetherInProcess(t, dir, 8);
  expect(outcomes(results)).toStrictEqual([...Array(7).fill('refused'), 'started']);
  await connect(t, join(dir, 'w.sock'));
});

test('a worker that reads the lock file while another worker takes the lock never finds it empty', async () => {
  const lockPath = join(await tempDir(), 'w.lock');
  const seen = new Set<string>();
  for (let attempt = 0; attempt < 50; attempt += 1) {
    await rm(lockPath, { force: true });
    let done = false;
    const taking = lock(lockPath, 0).finally(() => {
      done = true;
    });
    while (!done) {
      seen.add(await readFile(lockPath, 'utf8').catch(() => 'missing'));
    }
    await taking;
  }
  expect(seen.has('')).toBe(false);
});

test('a worker that closes leaves the socket and lock files that another worker owns', async (t) => {
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  const lockPath = join(dir, 'w.lock');
  const started = (await startWorker({
    root: '/repo',
    socketPath,
    lockPath,
    version: '2.0.0',
    runRepo: fakeRuns().runRepo,
  }))!;
  expect(started).toBeTruthy();
  const other = spawn('sleep', ['30']);
  t.onTestFinished(async () => {
    await other.kill('SIGKILL');
  });
  const otherLock = `${other.pid} ${await processStart(other.pid!)}\n`;
  await rm(lockPath);
  await writeFile(lockPath, otherLock);
  await rm(socketPath);
  await writeFile(socketPath, '');
  await started.close();
  expect(await readFile(lockPath, 'utf8')).toBe(otherLock);
  expect(await stat(socketPath)).toBeTruthy();
});

function exists(code: string): Error {
  return Object.assign(new Error(code), { code });
}

async function withFs(t: TestContext, mocks: Record<string, (...args: never[]) => unknown>) {
  for (const [name, implementation] of Object.entries(mocks)) {
    const spied = vi.spyOn(
      fsPromises as unknown as Record<string, (...args: never[]) => unknown>,
      name,
    );
    spied.mockImplementation(implementation);
  }
  syncBuiltinESMExports();
  t.onTestFinished(() => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  });
}

test('a worker that breaks a stale lock keeps the lock file that another worker links after it finds none', async (t) => {
  const lockPath = join(await tempDir(), 'w.lock');
  const otherLock = `${process.pid} ${await processStart(process.pid)}\n`;
  const realLink = fsPromises.link;
  const realOpen = fsPromises.open;
  let refused = false;
  let taken = false;
  await withFs(t, {
    link: async (source: string, target: string) => {
      if (target === lockPath && !refused) {
        refused = true;
        throw exists('EEXIST');
      }
      return realLink(source, target);
    },
    open: async (path: string, flags: string) => {
      const file = await realOpen(path, flags).catch(() => undefined);
      if (path === lockPath && file === undefined && !taken) {
        taken = true;
        await writeFile(lockPath, otherLock, { flag: 'wx' });
      }
      return file ?? Promise.reject(exists('ENOENT'));
    },
  });
  expect(await lock(lockPath, 0)).toBe(undefined);
  expect(await readFile(lockPath, 'utf8')).toBe(otherLock);
});

test('a worker whose break file link fails keeps the break file that another worker takes after it finds none', async (t) => {
  const lockPath = join(await tempDir(), 'w.lock');
  const breakPath = `${lockPath}.break`;
  await writeFile(lockPath, '999999999 Thu Jan  1 00:00:00 1970\n');
  const otherBreak = `${process.pid} ${await processStart(process.pid)}\n`;
  const realLink = fsPromises.link;
  const realOpen = fsPromises.open;
  let refused = false;
  let taken = false;
  let breakReads = 0;
  let readTwice = (): void => undefined;
  const heldTwice = new Promise<void>((resolve) => {
    readTwice = resolve;
  });
  await withFs(t, {
    link: async (source: string, target: string) => {
      if (target === breakPath && !refused) {
        refused = true;
        throw exists('EEXIST');
      }
      return realLink(source, target);
    },
    open: async (path: string, flags: string) => {
      const file = await realOpen(path, flags).catch(() => undefined);
      if (path === breakPath && file === undefined && !taken) {
        taken = true;
        await writeFile(breakPath, otherBreak, { flag: 'wx' });
      }
      if (path === breakPath && file !== undefined && (breakReads += 1) === 2) {
        readTwice();
      }
      return file ?? Promise.reject(exists('ENOENT'));
    },
  });
  const taking = lock(lockPath, 5000);
  await heldTwice;
  expect(await readFile(breakPath, 'utf8').catch(() => 'missing')).toBe(otherBreak);
  await rm(breakPath);
  expect(await taking).toBeTruthy();
});

test('a worker takes over an empty lock file that a worker which crashed while writing it left', async () => {
  const lockPath = join(await tempDir(), 'w.lock');
  await writeFile(lockPath, '');
  const taking = lock(lockPath, 0);
  const timeout = new Promise((resolve) => setTimeout(resolve, 2000, 'still waiting'));
  const result = await Promise.race([taking, timeout]);
  expect(result).not.toBe('still waiting');
  expect(result).toBeTruthy();
  expect(await readFile(lockPath, 'utf8')).toBe(
    `${process.pid} ${await processStart(process.pid)}\n`,
  );
});

test('a worker that cannot read its own start time gets an error and leaves no lock file', async () => {
  const lockPath = join(await tempDir(), 'w.lock');
  await expect(lock(lockPath, 0, async () => undefined)).rejects.toThrow(
    expect.objectContaining({ message: 'cannot read the start time of this process' }),
  );
  await expect(stat(lockPath)).rejects.toThrow(expect.objectContaining({ code: 'ENOENT' }));
});

test('a worker takes over the lock when its process id now belongs to a process that is not a worker', async (t) => {
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  const lockPath = join(dir, 'w.lock');
  const other = spawn('sleep', ['30']);
  t.onTestFinished(async () => {
    await other.kill('SIGKILL');
  });
  await writeFile(lockPath, `${other.pid} Thu Jan  1 00:00:00 1970\n`);
  const started = (await startWorker({
    root: '/repo',
    socketPath,
    lockPath,
    version: '2.0.0',
    runRepo: fakeRuns().runRepo,
    lockWaitMs: 0,
  }))!;
  expect(started).toBeTruthy();
  t.onTestFinished(async () => {
    await started.close();
  });
  await connect(t, socketPath);
});

async function startTogether(t: TestContext, dir: string, count: number): Promise<string[]> {
  const inner = [
    `import { startWorker } from ${JSON.stringify(SERVE)};`,
    `process.stdout.write('ready\\n');`,
    `await new Promise((resolve) => process.stdin.once('data', resolve));`,
    'const started = await startWorker({',
    `  root: '/repo',`,
    `  socketPath: ${JSON.stringify(join(dir, 'w.sock'))},`,
    `  lockPath: ${JSON.stringify(join(dir, 'w.lock'))},`,
    `  version: '2.0.0',`,
    '  runRepo: async () => 0,',
    '  lockWaitMs: 0,',
    '});',
    `process.stdout.write(started === undefined ? 'refused\\n' : 'serving\\n');`,
    'if (started === undefined) process.exit(0);',
  ].join('\n');
  const children = Array.from({ length: count }, () => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', inner], {
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    t.onTestFinished(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      await exited;
      await rm(join(dir, 'w.sock'), { force: true });
      await rm(join(dir, 'w.lock'), { force: true });
    });
    let output = '';
    child.stdout.setEncoding('utf8');
    const ready = new Promise<void>((resolve) =>
      child.stdout.on('data', (chunk: string) => {
        output += chunk;
        if (output.startsWith('ready\n')) {
          resolve();
        }
      }),
    );
    const result = new Promise<string>((resolve) =>
      child.stdout.on('data', () => {
        const lines = output.split('\n');
        if (lines.length > 2) {
          resolve(lines[1]!);
        }
      }),
    );
    return { child, ready, result };
  });
  await Promise.all(children.map(({ ready }) => ready));
  for (const { child } of children) {
    child.stdin.write('go\n');
  }
  return Promise.all(children.map(({ result }) => result));
}

test('two workers that start together in one repository, with or without a stale lock, leave exactly one serving', async (t) => {
  for (const stale of [false, true, false, true, false, true, false, true]) {
    const dir = await tempDir();
    if (stale) {
      await writeFile(join(dir, 'w.lock'), '999999999 Thu Jan  1 00:00:00 1970\n');
    }
    const results = await startTogether(t, dir, 2);
    expect(results.sort(), `stale lock: ${stale}`).toStrictEqual(['refused', 'serving']);
    const client = await connect(t, join(dir, 'w.sock'));
    expect(await client.next(runsOf)).toStrictEqual({ type: 'runs', runs: {} });
  }
});

test('a worker that closes leaves a lock file that another worker in the same process took', async () => {
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  const lockPath = join(dir, 'w.lock');
  const started = (await startWorker({
    root: '/repo',
    socketPath,
    lockPath,
    version: '2.0.0',
    runRepo: fakeRuns().runRepo,
    idleMs: 50,
  }))!;
  expect(started).toBeTruthy();
  await writeFile(join(dir, 'other.lock'), `${process.pid} ${await processStart(process.pid)}\n`);
  await rename(join(dir, 'other.lock'), lockPath);
  await started.closed;
  expect(await readdir(dir)).toStrictEqual(['w.lock']);
});

async function spawnWorker(
  t: TestContext,
  root: string,
  script: string,
  cleanup?: () => Promise<void>,
) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
  t.onTestFinished(async () => {
    try {
      await cleanup?.();
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
      await exited;
      await stopWorker(root);
    }
  });
  let output = '';
  await new Promise<void>((resolve) => {
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      output += chunk;
      if (output.includes('worker.start')) {
        resolve();
      }
    });
  });
  return { child, exited, output: () => output };
}

async function servingWorker(t: TestContext, root: string) {
  return spawnWorker(
    t,
    root,
    `import { serve } from ${JSON.stringify(SERVE)}; await serve(${JSON.stringify(root)});`,
    () => stopWorker(root),
  );
}

test('a worker whose socket is replaced removes its own lock and a later release leaves a replacement socket and a replacement lock that reuses its old inode', async (t) => {
  const { dir, socketPath, lockPath, started } = await socketWorker(t, {
    socketCheckMs: 100,
  });
  const client = await connect(t, socketPath);
  await client.next(runsOf);
  const oldLockId = (await stat(lockPath)).ino;
  const lockText = await readFile(lockPath, 'utf8');
  const savedLock = join(dir, 'saved.lock');
  await link(lockPath, savedLock);
  const replacementSocket = join(dir, 'replacement.sock');
  const replacementServer = new Server();
  await new Promise<void>((resolve) => replacementServer.listen(replacementSocket, resolve));
  t.onTestFinished(async () => {
    await new Promise<void>((resolve) => replacementServer.close(() => resolve()));
  });
  const replacementSocketId = (await stat(replacementSocket)).ino;
  await rename(replacementSocket, socketPath);
  await started.closed;
  await until(() => !existsSync(lockPath), 'the worker to remove its own lock after socket loss');
  await rename(savedLock, lockPath);
  expect((await stat(lockPath)).ino).toBe(oldLockId);
  started.release();
  expect(existsSync(lockPath)).toBe(true);
  expect((await stat(lockPath)).ino).toBe(oldLockId);
  expect(await readFile(lockPath, 'utf8')).toBe(lockText);
  expect((await stat(socketPath)).isSocket()).toBe(true);
  expect((await stat(socketPath)).ino).toBe(replacementSocketId);
  const connection = createConnection(socketPath);
  await new Promise<void>((resolve, reject) => {
    connection.once('connect', resolve);
    connection.once('error', reject);
  });
  connection.destroy();
});

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
  test(`a worker that gets ${signal} leaves a socket and lock file that are not its own`, async (t) => {
    const root = await tempDir();
    const { socketPath, lockPath } = workerPaths(root);
    const { child, exited } = await servingWorker(t, root);
    const dir = dirname(lockPath);
    await writeFile(join(dir, 'other.sock'), '');
    await writeFile(join(dir, 'other.lock'), `${child.pid} ${await processStart(child.pid!)}\n`);
    await rename(join(dir, 'other.lock'), lockPath);
    await rename(join(dir, 'other.sock'), socketPath);
    child.kill(signal);
    await exited;
    expect((await readdir(dir)).sort()).toStrictEqual(['worker.lock', 'worker.sock']);
  });
}

const SIGNAL_CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
  test(`a worker that gets ${signal} writes worker.exit with reason ${signal} and code ${SIGNAL_CODES[signal]}`, async (t) => {
    const { child, exited, output } = await servingWorker(t, await tempDir());
    child.kill(signal);
    await exited;
    expect(output()).toMatch(
      new RegExp(
        `^\\d\\d:\\d\\d:\\d\\d worker\\.exit reason=${signal} code=${SIGNAL_CODES[signal]}\n$`,
        'm',
      ),
    );
  });
}

const EXEC = new URL('../src/shared/exec.mts', import.meta.url).href;

const CHILDREN = new URL('../src/shared/children.mts', import.meta.url).href;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killProcessGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (error) {
    if (!hasCode(error, 'ESRCH') && !hasCode(error, 'EPERM')) {
      throw error;
    }
  }
}

async function stubbornWorker(t: TestContext, onUser = '', stopGraceMs?: number) {
  const root = await tempDir();
  const pidFile = join(root, 'command.pid');
  const laterFile = join(root, 'later.pid');
  const command = `trap '' INT TERM HUP; echo $$ > ${pidFile}; while :; do sleep 0.2; done`;
  const later = `echo $$ > ${laterFile}; sleep 600`;
  const agent = `void withRunChildren(runChildren(), async () => { void run('bash', ['-c', ${JSON.stringify(command)}], { timeoutMs: 120000 }); await new Promise((resolve) => onStop(resolve)); await run('bash', ['-c', ${JSON.stringify(later)}]); }).catch(() => undefined);`;
  let pid = 0;
  const { child, exited, output } = await spawnWorker(
    t,
    root,
    `import { serve } from ${JSON.stringify(SERVE)}; import { run } from ${JSON.stringify(EXEC)}; import { onStop, runChildren, withRunChildren } from ${JSON.stringify(CHILDREN)}; const serving = serve(${JSON.stringify(root)}, undefined, ${stopGraceMs}); process.on('SIGUSR2', () => { ${onUser} }); while (process.listenerCount('SIGTERM') === 0) { await new Promise((resolve) => setTimeout(resolve, 10)); } ${agent} await serving;`,
    async () => {
      if (pid !== 0) {
        killProcessGroup(pid);
      }
      await stopWorker(root);
    },
  );
  while (pid === 0) {
    pid = Number(await readFile(pidFile, 'utf8').catch(() => '0'));
  }
  t.onTestFinished(() => {
    killProcessGroup(pid);
  });
  return { root, child, exited, pid, laterFile, output };
}

async function crashWithStubbornCommand(t: TestContext, crash: string) {
  const { root, child, exited, pid, output } = await stubbornWorker(t, crash);
  const { lockPath } = workerPaths(root);
  child.kill('SIGUSR2');
  const code = await exited;
  const deadline = Date.now() + 2000;
  while (alive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const left = await readdir(dirname(lockPath));
  return {
    code,
    commandAlive: alive(pid),
    lockLeft: left.includes('worker.lock'),
    socketLeft: left.includes('worker.sock'),
    output: output(),
  };
}

test('a worker that throws an uncaught error while a command runs kills the command, prints the error, removes its lock and socket files and exits with code 1', async (t) => {
  const result = await crashWithStubbornCommand(t, "throw new Error('worker boom');");
  expect(result.code).toBe(1);
  expect(result.commandAlive).toBe(false);
  expect(result.lockLeft).toBe(false);
  expect(result.socketLeft).toBe(false);
  expect(result.output).toMatch(/worker boom/);
});

test('a worker that crashes writes worker.exit with reason crash, code 1 and the error, then the stack on the lines below', async (t) => {
  const result = await crashWithStubbornCommand(t, "throw new Error('worker boom');");
  expect(result.output).toMatch(
    /^\d\d:\d\d:\d\d worker\.exit reason=crash code=1 error=worker boom\nError: worker boom\n {4}at /m,
  );
});

test('a worker that leaves a promise rejection unhandled while a command runs kills the command, prints the error, removes its lock and socket files and exits with code 1', async (t) => {
  const result = await crashWithStubbornCommand(
    t,
    "void Promise.reject(new Error('worker boom'));",
  );
  expect(result.code).toBe(1);
  expect(result.commandAlive).toBe(false);
  expect(result.lockLeft).toBe(false);
  expect(result.socketLeft).toBe(false);
  expect(result.output).toMatch(/worker boom/);
});

const AGENTS = new URL('../src/worker/agents.mts', import.meta.url).href;

const OBSERVE = new URL('../src/worker/observe.mts', import.meta.url).href;

test('a worker that crashes while an agent that ignores SIGTERM runs kills the agent at once and exits with code 1', async (t) => {
  const root = await tempDir();
  const bin = join(root, 'bin');
  const pidFile = join(root, 'agent.pid');
  await mkdir(bin);
  await writeFile(
    join(bin, 'claude'),
    `#!/bin/sh\ntrap '' TERM\necho $$ > ${pidFile}\nwhile :; do sleep 0.2; done\n`,
    { mode: 0o755 },
  );
  const request = {
    name: 'coder',
    cwd: root,
    prompt: 'hi',
    cli: 'claude',
    model: 'opus',
    runtime: { env: { PATH: `${bin}:${process.env.PATH}` } },
  };
  const { child, exited } = await spawnWorker(
    t,
    root,
    `import { serve } from ${JSON.stringify(SERVE)}; import { runAgent } from ${JSON.stringify(AGENTS)}; import { Recorder } from ${JSON.stringify(OBSERVE)}; import { runChildren, withRunChildren } from ${JSON.stringify(CHILDREN)}; const serving = serve(${JSON.stringify(root)}); process.on('SIGUSR2', () => { throw new Error('worker boom'); }); const recorder = await Recorder.create(${JSON.stringify(root)}); void withRunChildren(runChildren(), () => runAgent(recorder, ${JSON.stringify(request)})).catch(() => undefined); await serving;`,
  );
  let pid = 0;
  while (pid === 0) {
    pid = Number(await readFile(pidFile, 'utf8').catch(() => '0'));
  }
  t.onTestFinished(() => {
    killProcessGroup(pid);
  });
  child.kill('SIGUSR2');
  expect(await exited).toBe(1);
  const deadline = Date.now() + 2000;
  while (alive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(alive(pid)).toBe(false);
});

test('a worker whose server emits an error after it listens writes worker.error with the error to its log, keeps its command running and still takes connections', async (t) => {
  const { root, child, pid, output } = await stubbornWorker(
    t,
    "for (const handle of process._getActiveHandles()) { if (handle.constructor.name === 'Server') { handle.emit('error', new Error('accept EMFILE')); } }",
  );
  child.kill('SIGUSR2');
  const deadline = Date.now() + 2000;
  while (!/worker\.(error|exit)/.test(output()) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(output()).toMatch(/^\d\d:\d\d:\d\d worker\.error error=accept EMFILE\n/m);
  expect(child.exitCode).toBe(null);
  expect(alive(pid)).toBe(true);
  const client = await connect(t, workerPaths(root).socketPath);
  expect((await client.next(runsOf)).type).toBe('runs');
});

const STOP_GRACE_MS = 1_000;

async function signalWithStubbornCommand(t: TestContext, signal: NodeJS.Signals) {
  const { child, exited, pid, laterFile } = await stubbornWorker(t, '', STOP_GRACE_MS);
  const started = Date.now();
  child.kill(signal);
  await exited;
  const laterPid = Number(await readFile(laterFile, 'utf8').catch(() => '0'));
  if (laterPid !== 0) {
    process.kill(-laterPid, 'SIGKILL');
  }
  return { elapsed: Date.now() - started, commandAlive: alive(pid), laterStarted: laterPid !== 0 };
}

test(
  'a worker with a 1-second stop grace that gets SIGTERM, SIGINT or SIGHUP while a command ignores them kills the command with SIGKILL about 2 seconds later, before it exits, and starts no command after the signal',
  { timeout: 40_000 },
  async (t) => {
    const results = await Promise.all(
      (['SIGTERM', 'SIGINT', 'SIGHUP'] as const).map((signal) =>
        signalWithStubbornCommand(t, signal),
      ),
    );
    for (const { elapsed, commandAlive, laterStarted } of results) {
      expect(commandAlive).toBe(false);
      expect(laterStarted).toBe(false);
      expect(elapsed > 1_900 && elapsed < 3_000, `took ${elapsed} ms`).toBeTruthy();
    }
  },
);

test('a client that sends start or stop to a worker that got SIGTERM while a command ignores it gets an error that the worker is stopping', async (t) => {
  const { root, child } = await stubbornWorker(t);
  const client = await connect(t, workerPaths(root).socketPath);
  await client.next(runsOf);
  child.kill('SIGTERM');
  await new Promise((resolve) => setTimeout(resolve, 500));
  client.send({ type: 'start', root, id: 'start' });
  client.send({ type: 'stop', root, after: 'issue', id: 'stop' });
  const errors = [
    await client.next((value) => value.type === 'error'),
    await client.next((value) => value.type === 'error'),
  ];
  expect(errors).toStrictEqual([
    { type: 'error', root, message: 'the worker is stopping', id: 'start' },
    { type: 'error', root, message: 'the worker is stopping', id: 'stop' },
  ]);
});

test('a worker that gets SIGTERM while a command ignores it keeps its lock from a second worker until the command ends, then exits and leaves no socket or lock file', async (t) => {
  const { root, child, exited, pid } = await stubbornWorker(t);
  const { socketPath, lockPath } = workerPaths(root);
  child.kill('SIGTERM');
  await new Promise((resolve) => setTimeout(resolve, 500));
  const second = await startWorker({
    root,
    socketPath,
    lockPath,
    version: '2.0.0',
    runRepo: fakeRuns().runRepo,
    lockWaitMs: 0,
  });
  t.onTestFinished(async () => {
    await second?.close();
  });
  expect(second).toBe(undefined);
  process.kill(-pid, 'SIGKILL');
  await exited;
  const left = await readdir(dirname(lockPath));
  expect(left.includes('worker.lock')).toBe(false);
  expect(left.includes('worker.sock')).toBe(false);
});

test('a worker that gets SIGTERM waits for a clean-up command started after the signal before it removes its lock and exits', async (t) => {
  const root = await tempDir();
  const pidFile = join(root, 'command.pid');
  const started = join(root, 'cleanup.started');
  const done = join(root, 'cleanup.done');
  const stubborn = `trap '' INT TERM HUP; echo $$ > ${pidFile}; while [ ! -f ${started} ]; do sleep 0.05; done`;
  const cleanup = `touch ${started}; sleep 1; touch ${done}`;
  const runs = `void withRunChildren(runChildren(), () => run('bash', ['-c', ${JSON.stringify(stubborn)}])); void withRunChildren(runChildren(), async () => { await run('sleep', ['600']); await evenWhenStopped(() => run('bash', ['-c', ${JSON.stringify(cleanup)}])); });`;
  const { child, exited } = await spawnWorker(
    t,
    root,
    `import { serve } from ${JSON.stringify(SERVE)}; import { run } from ${JSON.stringify(EXEC)}; import { evenWhenStopped, runChildren, withRunChildren } from ${JSON.stringify(CHILDREN)}; const serving = serve(${JSON.stringify(root)}); while (process.listenerCount('SIGTERM') === 0) { await new Promise((resolve) => setTimeout(resolve, 10)); } ${runs} await serving;`,
  );
  while ((await readFile(pidFile, 'utf8').catch(() => '')) === '') {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  child.kill('SIGTERM');
  await exited;
  const { lockPath } = workerPaths(root);
  expect(existsSync(done)).toBe(true);
  expect((await readdir(dirname(lockPath))).includes('worker.lock')).toBe(false);
});

test(
  'a worker that gets SIGTERM kills a clean-up command started after the signal that ignores it before it removes its lock and exits',
  { timeout: 40_000 },
  async (t) => {
    const root = await tempDir();
    const pidFile = join(root, 'command.pid');
    const cleanupFile = join(root, 'cleanup.pid');
    const stubborn = `trap '' INT TERM HUP; echo $$ > ${pidFile}; while true; do sleep 0.05; done`;
    const cleanup = `trap '' INT TERM HUP; echo $$ > ${cleanupFile}; while true; do sleep 0.05; done`;
    const runs = `void withRunChildren(runChildren(), () => run('bash', ['-c', ${JSON.stringify(stubborn)}])); void withRunChildren(runChildren(), async () => { await run('sleep', ['600']); await evenWhenStopped(() => run('bash', ['-c', ${JSON.stringify(cleanup)}])); });`;
    const { child, exited } = await spawnWorker(
      t,
      root,
      `import { serve } from ${JSON.stringify(SERVE)}; import { run } from ${JSON.stringify(EXEC)}; import { evenWhenStopped, runChildren, withRunChildren } from ${JSON.stringify(CHILDREN)}; const serving = serve(${JSON.stringify(root)}, undefined, ${STOP_GRACE_MS}); while (process.listenerCount('SIGTERM') === 0) { await new Promise((resolve) => setTimeout(resolve, 10)); } ${runs} await serving;`,
    );
    while ((await readFile(pidFile, 'utf8').catch(() => '')) === '') {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    child.kill('SIGTERM');
    await exited;
    const cleanupPid = Number(await readFile(cleanupFile, 'utf8'));
    const cleanupAlive = alive(cleanupPid);
    if (cleanupAlive) {
      process.kill(-cleanupPid, 'SIGKILL');
    }
    const { lockPath } = workerPaths(root);
    expect(cleanupAlive).toBe(false);
    expect((await readdir(dirname(lockPath))).includes('worker.lock')).toBe(false);
  },
);

test('a worker that starts removes the draft files of dead processes and keeps those of live processes', async (t) => {
  const dir = await tempDir();
  const live = spawn('sleep', ['30']);
  t.onTestFinished(async () => {
    await live.kill('SIGKILL');
  });
  const draft = join(dir, `w.lock.999999999.${randomUUID()}`);
  const guardDraft = join(dir, `w.lock.break.999999999.${randomUUID()}`);
  const liveDraftName = `w.lock.${live.pid}.${randomUUID()}`;
  const liveGuardDraftName = `w.lock.break.${live.pid}.${randomUUID()}`;
  await writeFile(draft, '');
  await writeFile(guardDraft, '');
  await writeFile(join(dir, liveDraftName), '');
  await writeFile(join(dir, liveGuardDraftName), '');
  await writeFile(join(dir, '~w'), '');
  const started = (await startWorker({
    root: '/repo',
    socketPath: join(dir, 'w.sock'),
    lockPath: join(dir, 'w.lock'),
    version: '2.0.0',
    runRepo: fakeRuns().runRepo,
    idleMs: 50,
  }))!;
  expect(started).toBeTruthy();
  await started.closed;
  expect((await readdir(dir)).sort()).toStrictEqual([liveDraftName, liveGuardDraftName].sort());
});

test('a worker whose stale draft listing fails after taking the lock still starts and keeps another worker out', async (t) => {
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  const lockPath = join(dir, 'w.lock');
  const realReaddir = fsPromises.readdir;
  await withFs(t, {
    readdir: async (path: string) => {
      if (path === dir) {
        throw new Error('draft listing failed');
      }
      return realReaddir(path);
    },
  });
  const started = await startWorker({
    root: '/repo',
    socketPath,
    lockPath,
    version: '2.0.0',
    runRepo: fakeRuns().runRepo,
  });
  expect(started).toBeTruthy();
  expect(await lockHolder(lockPath)).toBe(process.pid);
  const competitor = await startWorker({
    root: '/repo',
    socketPath,
    lockPath,
    version: '2.0.0',
    runRepo: fakeRuns().runRepo,
    lockWaitMs: 0,
  });
  expect(competitor).toBe(undefined);
  await started!.close();
});

test('a worker whose stale draft removal fails after taking the lock still starts and keeps another worker out', async (t) => {
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  const lockPath = join(dir, 'w.lock');
  const deadDraft = join(dir, `w.lock.999999999.${randomUUID()}`);
  await writeFile(deadDraft, '');
  const realRm = fsPromises.rm;
  await withFs(t, {
    rm: async (path: string, options?: Parameters<typeof realRm>[1]) => {
      if (path === deadDraft) {
        throw new Error('draft removal failed');
      }
      return realRm(path, options);
    },
  });
  const started = await startWorker({
    root: '/repo',
    socketPath,
    lockPath,
    version: '2.0.0',
    runRepo: fakeRuns().runRepo,
  });
  expect(started).toBeTruthy();
  expect(await lockHolder(lockPath)).toBe(process.pid);
  const competitor = await startWorker({
    root: '/repo',
    socketPath,
    lockPath,
    version: '2.0.0',
    runRepo: fakeRuns().runRepo,
    lockWaitMs: 0,
  });
  expect(competitor).toBe(undefined);
  await started!.close();
});

test('a worker whose lock link fails with a real error rejects and leaves no lock file or socket', async (t) => {
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  const lockPath = join(dir, 'w.lock');
  const realLink = fsPromises.link;
  await withFs(t, {
    link: async (source: string, target: string) => {
      if (target === lockPath) {
        throw Object.assign(new Error('lock link failed'), { code: 'EACCES' });
      }
      return realLink(source, target);
    },
  });
  await expect(
    startWorker({
      root: '/repo',
      socketPath,
      lockPath,
      version: '2.0.0',
      runRepo: fakeRuns().runRepo,
    }),
  ).rejects.toThrow('lock link failed');
  expect(await readdir(dir)).toStrictEqual([]);
});

test('a worker that cannot publish its socket rejects and leaves no lock file and no listening socket', async () => {
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  await mkdir(join(socketPath, 'taken'), { recursive: true });
  const servers: Server[] = [];
  const listen = Server.prototype.listen;
  vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
    this: Server,
    ...args: unknown[]
  ) {
    servers.push(this);
    return listen.apply(this, args as Parameters<typeof listen>);
  } as never);
  await expect(
    startWorker({
      root: '/repo',
      socketPath,
      lockPath: join(dir, 'w.lock'),
      version: '2.0.0',
      runRepo: fakeRuns().runRepo,
    }),
  ).rejects.toThrow();
  expect(await readdir(dir)).toStrictEqual(['w.sock']);
  expect(servers.map((server) => server.listening)).toStrictEqual([false]);
});

test('a worker that cannot publish its socket nor remove its draft rejects and leaves no lock file and no listening socket', async (t) => {
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  await mkdir(join(socketPath, 'taken'), { recursive: true });
  const servers: Server[] = [];
  const listen = Server.prototype.listen;
  vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
    this: Server,
    ...args: unknown[]
  ) {
    servers.push(this);
    return listen.apply(this, args as Parameters<typeof listen>);
  } as never);
  const realRm = fsPromises.rm;
  await withFs(t, {
    rm: async (path: string, options: Parameters<typeof realRm>[1]) => {
      if (path === join(dir, '~w') && servers.length > 0) {
        throw new Error('draft removal failed');
      }
      return realRm(path, options);
    },
  });
  await expect(
    startWorker({
      root: '/repo',
      socketPath,
      lockPath: join(dir, 'w.lock'),
      version: '2.0.0',
      runRepo: fakeRuns().runRepo,
    }),
  ).rejects.toThrow();
  expect(existsSync(join(dir, 'w.lock'))).toBe(false);
  expect(servers.map((server) => server.listening)).toStrictEqual([false]);
});

test('a worker that cannot listen on its socket rejects and leaves no lock file', async () => {
  const dir = await tempDir();
  vi.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server) {
    process.nextTick(() => this.emit('error', new Error('listen failed')));
    return this;
  } as never);
  await expect(
    startWorker({
      root: '/repo',
      socketPath: join(dir, 'w.sock'),
      lockPath: join(dir, 'w.lock'),
      version: '2.0.0',
      runRepo: fakeRuns().runRepo,
    }),
  ).rejects.toThrow(/listen failed/);
  expect(await readdir(dir)).toStrictEqual([]);
});

test('a worker whose socket path is as long as the system allows starts and runs a client', async (t) => {
  const longest = process.platform === 'linux' ? 107 : 103;
  const padding = longest - Buffer.byteLength(join(await tempDir(), 'a', 'w.sock')) + 1;
  const { socketPath } = await worker(t, fakeRuns(), '2.0.0', 'a'.repeat(padding));
  expect(Buffer.byteLength(socketPath)).toBe(longest);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo' });
  await client.next((value) => value.type === 'runs' && value.runs['/repo'] !== undefined);
});

test('a worker that meets a newer client closes once no run is going', async (t) => {
  const fake = fakeRuns();
  const { socketPath, worker: started } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo', args: ['--watch', 'off'] });
  await client.next((value) => value.type === 'runs' && value.runs['/repo'] !== undefined);
  client.send({ type: 'hello', version: '2.1.0' });
  client.send({ type: 'start', root: '/repo', id: 'again' });
  await client.next((value) => value.type === 'runs' && value.id === 'again');
  expect(fake.controls().interrupts.afterIssue()).toBe(false);
  expect(fake.calls.length).toBe(1);
  fake.finish();
  await started.closed;
  await client.closed;
});

const upgrading = (value: WorkerMessage) =>
  value.type === 'runs' && value.runs['/repo']?.upgrade !== undefined;

test('a worker that meets a newer client during a watching run stops it after the running issues for an upgrade, and closes once it ends', async (t) => {
  const fake = fakeRuns();
  const { socketPath, worker: started } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo', args: ['--hunt', 'on'] });
  await client.next(huntingIs(true));
  const controls = fake.controls();
  controls.onEvent!({ kind: 'issue.start', issue: 7, ts: '2026-11-02T10:00:00.000Z' });
  client.send({ type: 'hello', version: '2.1.0' });
  const asked = await client.next(upgrading);
  expect(asked.type === 'runs' && asked.runs['/repo']!.status).toBe('stopping');
  expect(asked.type === 'runs' && asked.runs['/repo']!.upgrade).toStrictEqual({
    from: '2.0.0',
    to: '2.1.0',
  });
  expect(controls.interrupts.afterIssue()).toBe(true);
  expect(controls.interrupts.afterRound()).toBe(false);
  fake.finish();
  await started.closed;
  await client.closed;
});

test('a worker that meets a newer client and then sees watching turn on stops the run after the running issues for an upgrade', async (t) => {
  const fake = fakeRuns();
  const { socketPath } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo', args: ['--watch', 'off'] });
  await client.next(watchingIs(false));
  client.send({ type: 'hello', version: '2.1.0' });
  client.send({ type: 'watch', root: '/repo', on: true });
  await client.next(upgrading);
  expect(fake.controls().interrupts.afterIssue()).toBe(true);
});

test('a person who stops a run that stops for an upgrade sees the upgrade dropped from its progress', async (t) => {
  const fake = fakeRuns();
  const { socketPath, worker: started } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo', args: ['--watch', 'on'] });
  await client.next(watchingIs(true));
  client.send({ type: 'hello', version: '2.1.0' });
  await client.next(upgrading);
  client.send({ type: 'stop', root: '/repo' });
  const dropped = await client.next(
    (value) => value.type === 'runs' && value.runs['/repo']?.upgrade === undefined,
  );
  expect(dropped.type === 'runs' && dropped.runs['/repo']!.status).toBe('stopping');
  fake.finish();
  await started.closed;
});

test('a person who turns watching off on a run that stops for an upgrade sees the upgrade dropped from its progress', async (t) => {
  const fake = fakeRuns();
  const { socketPath, worker: started } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo', args: ['--watch', 'on'] });
  await client.next(watchingIs(true));
  client.send({ type: 'hello', version: '2.1.0' });
  await client.next(upgrading);
  client.send({ type: 'watch', root: '/repo', on: false });
  const dropped = await client.next(
    (value) => value.type === 'runs' && value.runs['/repo']?.upgrade === undefined,
  );
  expect(dropped.type === 'runs' && dropped.runs['/repo']!.watching).toBe(false);
  fake.finish();
  await started.closed;
});

test('a person who turns watching off on a run that stops for an upgrade sees the run claim and work the rest of the pass', async (t) => {
  const fake = fakeRuns();
  const processed: number[] = [];
  let release: () => void = () => undefined;
  const first = new Promise<void>((resolve) => {
    release = resolve;
  });
  const runRepo = fake.runRepo;
  fake.runRepo = (root, args, controls) => {
    void runRepo(root, args, controls);
    return runIssues({
      issues: async () => [issue(1), issue(2)],
      process: async (target) => {
        processed.push(target.number);
        if (target.number === 1) {
          await first;
        }
        return report(target.number, 'done');
      },
      stop: controls.interrupts.afterIssue,
    }).then(() => 0);
  };
  const { socketPath, worker: started } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo', args: ['--watch', 'on'] });
  await client.next(watchingIs(true));
  client.send({ type: 'hello', version: '2.1.0' });
  await client.next(upgrading);
  client.send({ type: 'watch', root: '/repo', on: false });
  await client.next(watchingIs(false));
  release();
  await client.next((value) => value.type === 'end');
  expect(processed).toStrictEqual([1, 2]);
  await started.closed;
});

test('a person who turns watching off on a run that stops because npm serves a newer next-issue sees the run claim the rest of the pass and end finished with no upgrade', async (t) => {
  const fake = fakeRuns();
  const processed: number[] = [];
  let release: () => void = () => undefined;
  const first = new Promise<void>((resolve) => {
    release = resolve;
  });
  const runRepo = fake.runRepo;
  fake.runRepo = (root, args, controls) => {
    void runRepo(root, args, controls);
    return runIssues({
      issues: async () => [issue(1), issue(2)],
      beforeClaim: async () => {
        if (processed.length > 0) {
          await controls.beforeClaim?.();
        }
      },
      process: async (target) => {
        processed.push(target.number);
        if (target.number === 1) {
          await first;
        }
        return report(target.number, 'done');
      },
      stop: controls.interrupts.afterIssue,
      concurrency: 2,
    }).then(() => 0);
  };
  const registry = await fakeRegistry(t, { version: '2.1.0' });
  const { socketPath, worker: started } = await worker(t, fake, '2.0.0', undefined, registry.url);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo', args: ['--watch', 'on'] });
  await client.next(upgrading);
  client.send({ type: 'watch', root: '/repo', on: false });
  await client.next(watchingIs(false));
  release();
  const ended = await client.next(
    (value) =>
      value.type === 'runs' &&
      (value.runs['/repo']?.status === 'finished' || value.runs['/repo']?.status === 'stopped'),
  );
  expect(ended.type === 'runs' && ended.runs['/repo']!.status).toBe('finished');
  expect(ended.type === 'runs' && ended.runs['/repo']!.upgrade).toBe(undefined);
  expect(processed).toStrictEqual([1, 2]);
  await started.closed;
});

async function clockedWorker(t: TestContext, registry: string, clock: Clock) {
  const fake = fakeRuns();
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  const started = (await startWorker({
    root: '/repo',
    socketPath,
    lockPath: join(dir, 'w.lock'),
    version: '2.0.0',
    runRepo: (root, args, controls) => fake.runRepo(root, args, controls),
    registry,
    npmClock: clock,
  }))!;
  expect(started).toBeTruthy();
  t.onTestFinished(async () => {
    await started.close();
  });
  return { fake, socketPath };
}

test('a watching run asks npm for the latest version at the start of a pass only when the last check, of a pass or a claim, is over an hour old', async (t) => {
  const registry = await fakeRegistry(t, { version: '2.0.0' });
  const clock = fakeClock();
  const { fake, socketPath } = await clockedWorker(t, registry.url, clock);
  const runRepo = fake.runRepo;
  const asks: number[] = [];
  let reads = 0;
  let waits = 0;
  let client: Client;
  fake.runRepo = (root, args, controls) => {
    void runRepo(root, args, controls);
    return watchIssues({
      issues: async () => {
        reads += 1;
        return reads === 2 ? [issue(1)] : [];
      },
      process: async (target) => report(target.number, 'done'),
      stop: controls.interrupts.afterIssue,
      beforeClaim: controls.beforeClaim,
      beforePass: controls.beforePass,
      wait: async (_minutes, woken) => {
        asks.push(registry.asked());
        clock.time += [45, 30, 35][Math.min(waits, 2)] * 60_000;
        waits += 1;
        if (asks.length >= 4) {
          client.send({ type: 'stop', root: '/repo' });
          while (!controls.interrupts.afterIssue()) {
            await sleep(10);
          }
          return false;
        }
        return controls.interrupts.sleep(0, woken);
      },
      passEnd: async () => undefined,
      unreadable: () => undefined,
      unavailable: () => undefined,
      agentCalls: () => 0,
      watching: controls.watching,
    }).then(() => 0);
  };
  client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo', args: ['--watch', 'on'] });
  await client.next((value) => value.type === 'end');
  expect(asks).toStrictEqual([1, 2, 2, 3]);
});

test('a watching run asks npm for the latest version at the start of a pass only when the last check, of a pass or a hunt, is over an hour old', async (t) => {
  const registry = await fakeRegistry(t, { version: '2.0.0' });
  const clock = fakeClock();
  const { fake, socketPath } = await clockedWorker(t, registry.url, clock);
  const runRepo = fake.runRepo;
  const asks: number[] = [];
  let waits = 0;
  let hunted: () => void = () => undefined;
  const firstHunt = new Promise<void>((resolve) => {
    hunted = resolve;
  });
  let client: Client;
  fake.runRepo = (root, args, controls) => {
    void runRepo(root, args, controls);
    return watchIssues({
      issues: async () => [],
      process: async () => {
        throw new Error('no issue to process');
      },
      stop: controls.interrupts.afterIssue,
      beforeHunt: controls.beforeHunt,
      beforePass: controls.beforePass,
      hunter: {
        cap: 1,
        ready: async () => [],
        hunt: async () => {
          hunted();
          return false;
        },
        wait: (_minutes, signal) =>
          new Promise((resolve) =>
            signal.addEventListener('abort', () => resolve(), { once: true }),
          ),
      },
      hunting: controls.hunting,
      watching: controls.watching,
      wait: async (_minutes, woken) => {
        asks.push(registry.asked());
        clock.time += [70, 30, 40][Math.min(waits, 2)] * 60_000;
        waits += 1;
        if (waits === 1) {
          client.send({ type: 'hunt', root: '/repo', on: true });
          await firstHunt;
        }
        if (asks.length >= 4) {
          client.send({ type: 'stop', root: '/repo' });
          while (!controls.interrupts.afterIssue()) {
            await sleep(10);
          }
          return false;
        }
        return controls.interrupts.sleep(0, woken);
      },
      passEnd: async () => undefined,
      unreadable: () => undefined,
      unavailable: () => undefined,
      agentCalls: () => 0,
    }).then(() => 0);
  };
  client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo', args: ['--watch', 'on'] });
  await client.next((value) => value.type === 'end');
  expect(asks).toStrictEqual([1, 2, 2, 3]);
});

type PassAfterUpgrade = {
  processed: number[];
  release: (issue: number) => void;
  firstEnded: Promise<void>;
};

function passAfterUpgrade(fake: ReturnType<typeof fakeRuns>): PassAfterUpgrade {
  const processed: number[] = [];
  const gates = new Map<number, () => void>();
  const opened = new Map<number, Promise<void>>();
  for (const number of [1, 2]) {
    opened.set(number, new Promise((resolve) => gates.set(number, resolve)));
  }
  let reads = 0;
  let firstEnded: () => void = () => undefined;
  const pass: PassAfterUpgrade = {
    processed,
    release: (number) => gates.get(number)?.(),
    firstEnded: new Promise((resolve) => {
      firstEnded = resolve;
    }),
  };
  const runRepo = fake.runRepo;
  fake.runRepo = (root, args, controls) => {
    void runRepo(root, args, controls);
    return runIssues({
      issues: async () => {
        reads += 1;
        if (reads === 2) {
          firstEnded();
        }
        return [issue(1), issue(2), issue(3)];
      },
      process: async (target) => {
        processed.push(target.number);
        await opened.get(target.number);
        return report(target.number, 'done');
      },
      stop: controls.interrupts.afterIssue,
      concurrency: 2,
    }).then(() => 0);
  };
  return pass;
}

test('a person who turns watching off on a run that stops for an upgrade after one of its issues ended sees the run claim the rest of the pass and end finished', async (t) => {
  const fake = fakeRuns();
  const pass = passAfterUpgrade(fake);
  const { socketPath, worker: started } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo', args: ['--watch', 'on'] });
  await client.next(watchingIs(true));
  client.send({ type: 'hello', version: '2.1.0' });
  await client.next(upgrading);
  pass.release(1);
  await pass.firstEnded;
  client.send({ type: 'watch', root: '/repo', on: false });
  await client.next(watchingIs(false));
  pass.release(2);
  const ended = await client.next(
    (value) => value.type === 'runs' && value.runs['/repo']?.status === 'finished',
  );
  expect(ended.type === 'runs' && ended.runs['/repo']!.status).toBe('finished');
  expect(pass.processed).toStrictEqual([1, 2, 3]);
  await started.closed;
});

test('a person who stops a run that stops for an upgrade after one of its issues ended and then turns watching off sees the run claim nothing more and end stopped', async (t) => {
  const fake = fakeRuns();
  const pass = passAfterUpgrade(fake);
  const { socketPath, worker: started } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo', args: ['--watch', 'on'] });
  await client.next(watchingIs(true));
  client.send({ type: 'hello', version: '2.1.0' });
  await client.next(upgrading);
  pass.release(1);
  await pass.firstEnded;
  client.send({ type: 'stop', root: '/repo' });
  await client.next((value) => value.type === 'runs' && value.runs['/repo']?.upgrade === undefined);
  client.send({ type: 'watch', root: '/repo', on: false });
  await client.next(watchingIs(false));
  pass.release(2);
  await client.next(stoppedRun);
  expect(pass.processed).toStrictEqual([1, 2]);
  await started.closed;
});

test('a person who stops a run that stops for an upgrade and then turns watching off sees the run still stop after the running issues', async (t) => {
  const fake = fakeRuns();
  const { socketPath, worker: started } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo', args: ['--watch', 'on'] });
  await client.next(watchingIs(true));
  client.send({ type: 'hello', version: '2.1.0' });
  await client.next(upgrading);
  client.send({ type: 'stop', root: '/repo' });
  await client.next((value) => value.type === 'runs' && value.runs['/repo']?.upgrade === undefined);
  client.send({ type: 'watch', root: '/repo', on: false });
  const stopping = await client.next(watchingIs(false));
  expect(stopping.type === 'runs' && stopping.runs['/repo']!.status).toBe('stopping');
  expect(fake.controls().interrupts.afterIssue()).toBe(true);
  fake.finish();
  await started.closed;
});

test('a person who turns watching off and then on for a run that stops for an upgrade sees the run end stopped for the upgrade', async (t) => {
  const fake = fakeRuns();
  const { socketPath, worker: started } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo', args: ['--watch', 'on'] });
  await client.next(watchingIs(true));
  client.send({ type: 'hello', version: '2.1.0' });
  await client.next(upgrading);
  client.send({ type: 'watch', root: '/repo', on: false });
  await client.next(watchingIs(false));
  client.send({ type: 'watch', root: '/repo', on: true });
  const resumed = await client.next(upgrading);
  expect(resumed.type === 'runs' && resumed.runs['/repo']!.watching).toBe(true);
  fake.finish();
  const ended = await client.next(stoppedRun);
  expect(ended.type === 'runs' && ended.runs['/repo']!.upgrade).toStrictEqual({
    from: '2.0.0',
    to: '2.1.0',
  });
  await started.closed;
});

async function loggedRun(t: TestContext, options: Partial<Parameters<typeof startWorker>[0]> = {}) {
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  const runLog = join(dir, 'run.jsonl');
  const fake = fakeRuns();
  let log = '';
  const started = (await startWorker({
    root: '/repo',
    socketPath,
    lockPath: join(dir, 'w.lock'),
    version: '2.0.0',
    runRepo: fake.runRepo,
    versionCheck: versionCheck(0),
    log: (text) => (log += text),
    ...options,
  }))!;
  expect(started).toBeTruthy();
  t.onTestFinished(async () => {
    await started.close();
  });
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo', args: ['--watch', 'on'] });
  await client.next(watchingIs(true));
  fake.controls().onEvent!({
    kind: 'run.start',
    log: runLog,
    runId: 'r',
    ts: '2026-11-02T10:00:00.000Z',
  });
  const runKinds = async () =>
    (await readFile(runLog, 'utf8').catch(() => ''))
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { fake, started, client, socketPath, runLog, runKinds, workerLog: () => log };
}

test('a worker whose run log cannot be written says so once in its own log and goes on without it', async (t) => {
  const { fake, started, client, runLog, runKinds, workerLog } = await loggedRun(t);
  await mkdir(runLog);
  client.send({ type: 'hello', version: '2.1.0' });
  await client.next(upgrading);
  expect(workerLog()).toMatch(
    /the run log .*run\.jsonl cannot be written \(.*\); the run goes on without it/,
  );
  client.send({ type: 'watch', root: '/repo', on: false });
  await client.next(watchingIs(false));
  expect(workerLog().match(/cannot be written/g)?.length).toBe(1);
  expect(await runKinds()).toStrictEqual([]);
  fake.finish();
  await started.closed;
});

test('a worker that meets a newer client during a watching run writes worker.upgrade with the old and new version to the run log and its own log', async (t) => {
  const { fake, started, client, runKinds, workerLog } = await loggedRun(t);
  client.send({ type: 'hello', version: '2.1.0' });
  await client.next(upgrading);
  const records = await runKinds();
  expect(records.map(({ kind, from, to, runId }) => ({ kind, from, to, runId }))).toStrictEqual([
    { kind: 'worker.upgrade', from: '2.0.0', to: '2.1.0', runId: 'r' },
  ]);
  expect(workerLog()).toMatch(/^\d\d:\d\d:\d\d worker\.upgrade from=2\.0\.0 to=2\.1\.0\n/m);
  fake.finish();
  await started.closed;
});

test('a worker that has stopped a run for a newer client retargets the upgrade when an even newer client connects and writes a new worker.upgrade', async (t) => {
  const { fake, started, client, runKinds, workerLog } = await loggedRun(t);
  client.send({ type: 'hello', version: '2.1.0' });
  await client.next(upgrading);
  client.send({
    type: 'hello',
    version: '2.2.0',
    launch: { command: 'npx', args: ['-y', 'next-issue@2.2.0', 'serve'] },
  });
  const asked = await client.next(
    (value) => value.type === 'runs' && value.runs['/repo']?.upgrade?.to === '2.2.0',
  );
  expect(asked.type === 'runs' && asked.runs['/repo']!.upgrade).toStrictEqual({
    from: '2.0.0',
    to: '2.2.0',
    resumes: true,
  });
  const records = await runKinds();
  expect(records.map(({ kind, from, to, runId }) => ({ kind, from, to, runId }))).toStrictEqual([
    { kind: 'worker.upgrade', from: '2.0.0', to: '2.1.0', runId: 'r' },
    { kind: 'worker.upgrade', from: '2.0.0', to: '2.2.0', runId: 'r' },
  ]);
  expect(workerLog()).toMatch(
    /^\d\d:\d\d:\d\d worker\.upgrade from=2\.0\.0 to=2\.1\.0\n\d\d:\d\d:\d\d worker\.upgrade from=2\.0\.0 to=2\.2\.0 resumes=true\n$/m,
  );
  client.send({ type: 'stop', root: '/repo' });
  await client.next((value) => value.type === 'runs' && value.runs['/repo']?.upgrade === undefined);
  fake.finish();
  await started.closed;
});

test('a worker that raises an upgrade target for a still newer client does not run the npx version check', async (t) => {
  const checked: string[] = [];
  const { fake, started, client } = await loggedRun(t, {
    versionCheck: versionCheck(0, checked),
  });
  client.send({ type: 'hello', version: '2.1.0' });
  await client.next(upgrading);
  client.send({ type: 'hello', version: '2.2.0' });
  const asked = await client.next(
    (value) => value.type === 'runs' && value.runs['/repo']?.upgrade?.to === '2.2.0',
  );
  expect(asked.type === 'runs' && asked.runs['/repo']!.upgrade).toStrictEqual({
    from: '2.0.0',
    to: '2.2.0',
  });
  expect(checked).toStrictEqual([]);
  fake.finish();
  await started.closed;
});

test('a worker that has stopped a run for a newer client retargets to a still newer npm version after checking that npx can run it', async (t) => {
  const registry = await fakeRegistry(t, { version: '2.2.0' });
  const checked: string[] = [];
  const { fake, started, client, runKinds, workerLog } = await loggedRun(t, {
    registry: registry.url,
    versionCheck: versionCheck(0, checked),
  });
  client.send({ type: 'hello', version: '2.1.0' });
  await client.next(upgrading);
  await fake.controls().beforeClaim?.();
  const asked = await client.next(
    (value) => value.type === 'runs' && value.runs['/repo']?.upgrade?.to === '2.2.0',
  );
  expect(asked.type === 'runs' && asked.runs['/repo']!.upgrade).toStrictEqual({
    from: '2.0.0',
    to: '2.2.0',
    resumes: true,
  });
  expect(checked).toStrictEqual(['2.2.0']);
  const records = await runKinds();
  expect(records.map(({ kind, from, to, runId }) => ({ kind, from, to, runId }))).toStrictEqual([
    { kind: 'worker.upgrade', from: '2.0.0', to: '2.1.0', runId: 'r' },
    { kind: 'worker.upgrade', from: '2.0.0', to: '2.2.0', runId: 'r' },
  ]);
  expect(workerLog()).toMatch(
    /^\d\d:\d\d:\d\d worker\.upgrade from=2\.0\.0 to=2\.1\.0\n\d\d:\d\d:\d\d worker\.upgrade from=2\.0\.0 to=2\.2\.0 resumes=true\n$/m,
  );
  client.send({ type: 'stop', root: '/repo' });
  await client.next((value) => value.type === 'runs' && value.runs['/repo']?.upgrade === undefined);
  fake.finish();
  await started.closed;
});

test('a worker that receives a client version or npm version that is not newer than its upgrade target leaves the upgrade unchanged', async (t) => {
  const registry = await fakeRegistry(t, { version: '2.1.0' });
  const checked: string[] = [];
  const { fake, started, client, socketPath, runKinds } = await loggedRun(t, {
    registry: registry.url,
    versionCheck: versionCheck(0, checked),
  });
  client.send({
    type: 'hello',
    version: '2.1.0',
    launch: { command: 'npx', args: ['-y', 'next-issue@2.1.0', 'serve'] },
  });
  await client.next(upgrading);
  client.send({
    type: 'hello',
    version: '2.0.5',
    launch: { command: 'npx', args: ['-y', 'next-issue@2.0.5', 'serve'] },
  });
  await fake.controls().beforeClaim?.();
  expect(checked).toStrictEqual([]);
  const observer = await connect(t, socketPath);
  const observed = await observer.next(runsOf);
  expect(observed.type === 'runs' && observed.runs['/repo']!.upgrade).toStrictEqual({
    from: '2.0.0',
    to: '2.1.0',
    resumes: true,
  });
  await observer.close();
  const records = await runKinds();
  expect(records.map(({ kind, from, to, runId }) => ({ kind, from, to, runId }))).toStrictEqual([
    { kind: 'worker.upgrade', from: '2.0.0', to: '2.1.0', runId: 'r' },
  ]);
  client.send({ type: 'stop', root: '/repo' });
  await client.next((value) => value.type === 'runs' && value.runs['/repo']?.upgrade === undefined);
  fake.finish();
  await started.closed;
});

test('a person who turns watching off on a run that stops for an upgrade finds worker.upgrade-cancelled in the run log and the worker log', async (t) => {
  const { fake, started, client, runKinds, workerLog } = await loggedRun(t);
  client.send({ type: 'hello', version: '2.1.0' });
  await client.next(upgrading);
  client.send({ type: 'watch', root: '/repo', on: false });
  await client.next(watchingIs(false));
  expect((await runKinds()).map(({ kind }) => kind)).toStrictEqual([
    'worker.upgrade',
    'worker.upgrade-cancelled',
  ]);
  expect(workerLog()).toMatch(/^\d\d:\d\d:\d\d worker\.upgrade-cancelled\n/m);
  fake.finish();
  await started.closed;
});

test('a person who starts with --watch off while the run stops for an upgrade finds worker.upgrade-cancelled in the run log and the worker log', async (t) => {
  const { fake, started, client, runKinds, workerLog } = await loggedRun(t);
  client.send({ type: 'hello', version: '2.1.0' });
  await client.next(upgrading);
  client.send({ type: 'start', root: '/repo', args: ['--watch', 'off'] });
  await client.next(watchingIs(false));
  expect((await runKinds()).map(({ kind }) => kind)).toStrictEqual([
    'worker.upgrade',
    'worker.upgrade-cancelled',
  ]);
  expect(workerLog()).toMatch(/^\d\d:\d\d:\d\d worker\.upgrade-cancelled\n/m);
  fake.finish();
  await started.closed;
});

test('a person who stops a run that stops for an upgrade finds no worker.upgrade-cancelled in the run log or the worker log', async (t) => {
  const { fake, started, client, runKinds, workerLog } = await loggedRun(t);
  client.send({ type: 'hello', version: '2.1.0' });
  await client.next(upgrading);
  client.send({ type: 'stop', root: '/repo' });
  await client.next((value) => value.type === 'runs' && value.runs['/repo']?.upgrade === undefined);
  fake.finish();
  await started.closed;
  expect((await runKinds()).map(({ kind }) => kind)).toStrictEqual(['worker.upgrade']);
  expect(workerLog()).not.toMatch(/worker\.upgrade-cancelled/);
});

test('a worker that hands its watching run over to a newer worker writes worker.upgrade with resumes and then worker.hand-over to the old run log and its own log, before the newer worker writes run.start', async (t) => {
  const root = await realpath(await tempDir('/tmp'));
  const { logPath: _logPath, ...paths } = workerPaths(root);
  const runLog = join(root, 'run.jsonl');
  const fake = fakeRuns();
  let log = '';
  const started = (await startWorker({
    root,
    ...paths,
    version: '2.0.0',
    runRepo: fake.runRepo,
    versionCheck: versionCheck(0),
    log: (text) => (log += text),
  }))!;
  expect(started).toBeTruthy();
  t.onTestFinished(async () => {
    await started.close();
    await stopWorker(root);
  });
  const runOf = (value: WorkerMessage) => (value.type === 'runs' ? value.runs[root] : undefined);
  const client = await connect(t, paths.socketPath);
  client.send({ type: 'start', root, args: ['--watch', 'on'] });
  await client.next((value) => runOf(value)?.watching === true);
  fake.controls().onEvent!({
    kind: 'run.start',
    log: runLog,
    runId: 'r',
    ts: '2026-11-02T10:00:00.000Z',
  });
  client.send({
    type: 'hello',
    version: '2.1.0',
    launch: { command: process.execPath, args: [SUCCESSOR, '2.1.0', '0', '0', runLog] },
  });
  await client.next((value) => runOf(value)?.upgrade !== undefined);
  await client.close();
  fake.finish();
  await started.closed;
  const fresh = await connect(t, paths.socketPath);
  await fresh.next((value) => runOf(value)?.status === 'running');
  const records = (await readFile(runLog, 'utf8'))
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(records.map(({ kind, to, version }) => ({ kind, to, version }))).toStrictEqual([
    { kind: 'worker.upgrade', to: '2.1.0', version: undefined },
    { kind: 'worker.hand-over', to: '2.1.0', version: undefined },
    { kind: 'run.start', to: undefined, version: '2.1.0' },
  ]);
  expect(records[0]!.resumes).toBe(true);
  expect(log).toMatch(
    /^\d\d:\d\d:\d\d worker\.upgrade from=2\.0\.0 to=2\.1\.0 resumes=true\n\d\d:\d\d:\d\d worker\.hand-over to=2\.1\.0\n\d\d:\d\d:\d\d worker\.exit reason=hand-over code=0\n$/,
  );
  fresh.send({ type: 'stop', root });
  await fresh.next((value) => runOf(value)?.status === 'stopped');
});

test('a person who turns watching or hunting on for a run they stopped gets an error with the id of the request and the run still stops', async (t) => {
  const fake = fakeRuns();
  const { socketPath } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo', args: ['--watch', 'off'] });
  await client.next(watchingIs(false));
  client.send({ type: 'stop', root: '/repo' });
  await client.next(stopping);
  client.send({ type: 'watch', root: '/repo', on: true, id: 'watch-1' });
  client.send({ type: 'hunt', root: '/repo', on: true, id: 'hunt-1' });
  const errors: WorkerMessage[] = [];
  for (let count = 0; count < 2; count += 1) {
    errors.push(await client.next((value) => value.type === 'error'));
  }
  expect(errors).toStrictEqual([
    { type: 'error', root: '/repo', message: 'the run is stopping', id: 'watch-1' },
    { type: 'error', root: '/repo', message: 'the run is stopping', id: 'hunt-1' },
  ]);
  const controls = fake.controls();
  expect(controls.watching?.on()).toBe(false);
  expect(controls.hunting?.on()).toBe(false);
  expect(controls.interrupts.afterIssue()).toBe(true);
});

test('a person who starts a run they stopped after the issue gets an error with the id of the start and the run ends as stopped', async (t) => {
  const { fake, client } = await startedRun(t);
  client.send({ type: 'stop', root: '/repo' });
  await client.next(stopping);
  client.send({ type: 'start', root: '/repo', id: 'start-1' });
  expect(await client.next((value) => value.type === 'error')).toStrictEqual({
    type: 'error',
    root: '/repo',
    message: 'the run is stopping',
    id: 'start-1',
  });
  expect(fake.controls().interrupts.afterIssue()).toBe(true);
  fake.finish();
  await client.next(stoppedRun);
});

test('a client that resumes a run while a run is going gets no error and no second run starts', async (t) => {
  const fake = fakeRuns();
  const { socketPath } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo', args: ['--watch', 'on'], resume: true });
  await client.next(watchingIs(true));
  client.send({ type: 'start', root: '/repo', args: ['--watch', 'on'], resume: true });
  client.send(AFTER);
  expect(await client.next((value) => value.type === 'error')).toStrictEqual(AFTER_ERROR);
  expect(fake.calls.length).toBe(1);
});

test('a client that resumes a run while the worker stops for an upgrade gets the restarting refusal with the id of its start and no second run starts', async (t) => {
  const { fake, client } = await startedRun(t);
  client.send({ type: 'hello', version: '2.1.0' });
  await client.next((value) => value.type === 'runs' && value.runs['/repo']?.upgrade !== undefined);
  client.send({
    type: 'start',
    root: '/repo',
    args: ['--watch', 'on'],
    resume: true,
    id: 'resume-1',
  });
  expect(await client.next((value) => value.type === 'error')).toStrictEqual({
    type: 'error',
    root: '/repo',
    message: 'the worker is restarting, try again soon',
    id: 'resume-1',
  });
  expect(fake.calls.length).toBe(1);
});

test('a worker that meets an older or equal client keeps running', async (t) => {
  const fake = fakeRuns();
  const { socketPath } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'hello', version: '1.9.9' });
  client.send({ type: 'hello', version: '2.0.0' });
  client.send({ type: 'start', root: '/repo' });
  await client.next((value) => value.type === 'runs' && value.runs['/repo'] !== undefined);
  expect(fake.calls.length).toBe(1);
});

async function idleWorker(t: TestContext, idleMs: number, log?: (text: string) => void) {
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  const fake = fakeRuns();
  const started = (await startWorker({
    root: '/repo',
    socketPath,
    lockPath: join(dir, 'w.lock'),
    version: '2.0.0',
    runRepo: fake.runRepo,
    idleMs,
    ...(log === undefined ? {} : { log }),
  }))!;
  expect(started).toBeTruthy();
  t.onTestFinished(async () => {
    await started.close();
  });
  return { dir, socketPath, fake, started };
}

test('a client that connects within the idle time after another client left keeps the worker open past the idle time and can start a run', async (t) => {
  const { socketPath, fake } = await idleWorker(t, 1_000);
  const first = await connect(t, socketPath);
  await first.next(runsOf);
  await first.close();
  await sleep(50);
  const second = await connect(t, socketPath);
  await sleep(1_500);
  second.send({ type: 'start', root: '/repo' });
  await second.next((value) => value.type === 'runs' && value.runs['/repo']?.status === 'running');
  expect(fake.calls.length).toBe(1);
});

test('a worker with no run whose last client leaves closes with reason idle only once the idle time has passed since then, and removes its socket and lock', async (t) => {
  let log = '';
  const { dir, socketPath, started } = await idleWorker(t, 1_000, (text) => (log += text));
  const first = await connect(t, socketPath);
  const second = await connect(t, socketPath);
  await first.next(runsOf);
  await second.next(runsOf);
  await first.close();
  await sleep(600);
  expect((await readdir(dir)).sort()).toStrictEqual(['w.lock', 'w.sock']);
  const left = performance.now();
  await second.close();
  await started.closed;
  expect(performance.now() - left).toBeGreaterThanOrEqual(990);
  expect(log).toMatch(/^\d\d:\d\d:\d\d worker\.exit reason=idle code=0\n$/m);
  expect(await readdir(dir)).toStrictEqual([]);
});

test('a worker whose last client leaves during a run keeps the run going and closes when it ends', async (t) => {
  const fake = fakeRuns();
  const { socketPath, dir, worker: started } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo' });
  await client.next((value) => value.type === 'runs' && value.runs['/repo'] !== undefined);
  await client.close();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect((await readdir(dir)).sort()).toStrictEqual(['w.lock', 'w.sock']);
  fake.finish();
  await started.closed;
  expect(await readdir(dir)).toStrictEqual([]);
});

test('a worker whose run ends while a client is connected sends the client the end, then closes and removes its socket and lock', async (t) => {
  const fake = fakeRuns();
  const { socketPath, dir, worker: started } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo' });
  await client.next((value) => value.type === 'runs' && value.runs['/repo'] !== undefined);
  fake.finish();
  expect((await client.next((value) => value.type === 'end')).type).toBe('end');
  await started.closed;
  await client.closed;
  expect(await readdir(dir)).toStrictEqual([]);
});

for (const [resume, what] of [
  [false, 'start'],
  [true, 'resumed start'],
] as const) {
  test(`a client whose ${what} arrives after a run ended and before the worker closes gets the shutting down refusal and no second run starts`, async (t) => {
    const fake = fakeRuns();
    const { socketPath, worker: started } = await worker(t, fake);
    const raw = createConnection(socketPath);
    const slow = new WebSocket('ws://localhost/', { createConnection: () => raw });
    await new Promise((resolve) => slow.once('open', resolve));
    t.onTestFinished(async () => {
      await slow.terminate();
    });
    raw.pause();
    const client = await connect(t, socketPath);
    client.send({ type: 'start', root: '/repo', args: ['--watch', 'off'] });
    await client.next((value) => value.type === 'runs' && value.runs['/repo'] !== undefined);
    const summary: RunSummary = {
      runId: 'run',
      logFile: 'run.jsonl',
      roles: {},
      counts: {},
      total: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      issues: Array.from({ length: 8000 }, (_, index) => ({
        issue: index + 1,
        outcome: 'needs-human' as const,
        reason: 'x'.repeat(1000),
        ciFixes: 0,
        reviewRounds: 0,
        ms: 0,
      })),
    };
    fake.controls().ended?.(summary);
    fake.finish();
    await client.next(
      (value) => value.type === 'runs' && value.runs['/repo']?.status === 'finished',
    );
    client.send({ type: 'start', root: '/repo', id: 'late', resume });
    const answer = await client.next(
      (value) =>
        value.type === 'error' ||
        (value.type === 'runs' && value.runs['/repo']?.status === 'running'),
    );
    raw.resume();
    await started.closed;
    expect(answer).toStrictEqual({
      type: 'error',
      root: '/repo',
      message: 'the worker is shutting down, try again soon',
      id: 'late',
    });
    expect(fake.calls.length).toBe(1);
  });
}

test('a client starts a run in one repository while the worker of another repository waits to restart', async (t) => {
  const busy = fakeRuns();
  const other = fakeRuns();
  const first = await worker(t, busy);
  const second = await worker(t, other);
  const waiting = await connect(t, first.socketPath);
  waiting.send({ type: 'start', root: '/repo' });
  await waiting.next((value) => value.type === 'runs' && value.runs['/repo'] !== undefined);
  waiting.send({ type: 'hello', version: '2.1.0' });
  const client = await connect(t, second.socketPath);
  client.send({ type: 'hello', version: '2.0.0' });
  client.send({ type: 'start', root: '/repo' });
  await client.next((value) => value.type === 'runs' && value.runs['/repo']?.status === 'running');
  expect(other.calls.length).toBe(1);
  busy.finish();
  other.finish();
});

test('a worker that runs a long time keeps only the newest whole lines of worker.log', async (t) => {
  const root = await tempDir();
  const logPath = join(root, '.next-issue', 'worker.log');
  await mkdir(dirname(logPath), { recursive: true });
  const line = `${'x'.repeat(99)}\n`;
  const old = `old ${line}`.repeat(110_000);
  await writeFile(logPath, old);
  const log = openSync(logPath, 'a');
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { serve } from ${JSON.stringify(SERVE)}; await serve(${JSON.stringify(root)}, 50);`,
    ],
    { stdio: ['ignore', log, log] },
  );
  closeSync(log);
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
  t.onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
    }
    await exited;
  });
  const trimmed = async (first: string, last: string): Promise<string> => {
    const deadline = Date.now() + 10_000;
    let text = '';
    while (Date.now() < deadline) {
      text = await readFile(logPath, 'utf8');
      if (text.startsWith(first) && text.includes(last) && text.length <= 5 * 1024 * 1024 + 200) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return text;
  };
  const first = await trimmed('old ', 'worker.start');
  expect(
    first.length <= 5 * 1024 * 1024 + 200,
    `worker.log holds ${first.length} bytes`,
  ).toBeTruthy();
  expect(first).toMatch(/^old x+\n/);
  await writeFile(`${logPath}.next`, `${first}${`new ${line}`.repeat(110_000)}`);
  await rename(`${logPath}.next`, logPath);
  const second = await trimmed('new ', `new ${line}`);
  expect(second.length <= 5 * 1024 * 1024).toBeTruthy();
  expect(second).toMatch(/^new x+\n/);
  expect(second.endsWith(`new ${line}`)).toBeTruthy();
});

test('a second worker that starts while another holds the lock only appends its own lines to an oversized worker.log', async (t) => {
  const root = await tempDir();
  const { lockPath, logPath } = workerPaths(root);
  await mkdir(dirname(logPath), { recursive: true });
  expect(await lock(lockPath, 0)).toBeTruthy();
  const old = `old ${'x'.repeat(99)}\n`.repeat(110_000);
  await writeFile(logPath, old);
  const log = openSync(logPath, 'a');
  const child = spawn(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { serve } from ${JSON.stringify(SERVE)}; process.exitCode = await serve(${JSON.stringify(root)}, 50);`,
    ],
    { stdio: ['ignore', log, log] },
  );
  closeSync(log);
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
  t.onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
    }
    await exited;
  });
  const code = await exited;
  expect(code).toBe(1);
  const text = await readFile(logPath, 'utf8');
  expect(
    text === `${old}another worker is running\n`,
    `worker.log holds ${text.length} bytes`,
  ).toBeTruthy();
});

test('a client of a run whose log cannot be written still sees its progress and the worker keeps answering', async (t) => {
  vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
  const fake = fakeRuns();
  let recorder: Recorder | undefined;
  const runRepo: typeof fake.runRepo = async (root, args, controls) => {
    const dir = await tempDir();
    recorder = await Recorder.create(dir, controls.onEvent, fullDisk);
    recorder.record('issues.fail', { error: 'first' });
    return fake.runRepo(root, args, controls);
  };
  const { client, socketPath } = await startedRun(t, { ...fake, runRepo });
  await client.next((value) => value.type === 'runs' && value.runs['/repo']?.error === 'first');
  await new Promise((resolve) => setTimeout(resolve, 50));
  recorder!.record('issues.fail', { error: 'second' });
  await client.next((value) => value.type === 'runs' && value.runs['/repo']?.error === 'second');
  const another = await connect(t, socketPath);
  await another.next((value) => value.type === 'hello');
  await recorder!.close();
  fake.finish();
  await client.next((value) => value.type === 'runs' && value.runs['/repo']?.status === 'failed');
});

test('a client of a watch run gets the summary of each pass, and a client of any other run gets none', async (t) => {
  const pass = {
    runId: 'r',
    logFile: 'l',
    roles: {},
    counts: {},
    total: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    issues: [],
  };
  for (const { args, sent } of [
    { args: ['--watch', 'on'], sent: true },
    { args: ['--watch', 'off'], sent: false },
  ]) {
    const fake = fakeRuns();
    const { socketPath, worker: started } = await worker(t, fake);
    const client = await connect(t, socketPath);
    client.send({ type: 'start', root: '/repo', args });
    await client.next((value) => value.type === 'runs' && value.runs['/repo'] !== undefined);
    expect(fake.controls().print !== undefined).toBe(sent);
    await fake.controls().print?.(pass);
    if (sent) {
      expect(await client.next((value) => value.type === 'pass')).toStrictEqual({
        type: 'pass',
        root: '/repo',
        summary: pass,
      });
    }
    fake.finish();
    await started.close();
  }
});

test('a client that stops a run waiting between passes is told it waits, and whether a hunt is going', async (t) => {
  for (const hunting of [false, true]) {
    const { fake, client } = await startedRun(t);
    fake.controls().onHunter?.(() => hunting);
    const slept = fake.controls().interrupts.sleep(60_000);
    client.send({ type: 'stop', root: '/repo', id: 'stop-1' });
    expect(await client.next((value) => value.type === 'stopping')).toStrictEqual({
      type: 'stopping',
      root: '/repo',
      waiting: true,
      hunting,
      id: 'stop-1',
    });
    expect(await slept).toBe(false);
    fake.finish();
  }
});

test('a client that stops a run working on issues is told it does not wait, and whether a hunt is going', async (t) => {
  for (const hunting of [false, true]) {
    const { fake, client } = await startedRun(t);
    fake.controls().onHunter?.(() => hunting);
    client.send({ type: 'stop', root: '/repo', after: 'round' });
    expect(await client.next((value) => value.type === 'stopping')).toStrictEqual({
      type: 'stopping',
      root: '/repo',
      waiting: false,
      hunting,
    });
    fake.finish();
  }
});

async function endedResume(t: TestContext) {
  const fake = fakeRuns();
  const { socketPath, worker: started } = await worker(t, fake);
  const starter = await connect(t, socketPath);
  starter.send({ type: 'start', root: '/repo', resume: true });
  await starter.next((value) => value.type === 'runs' && value.runs['/repo']?.status === 'running');
  fake.finish(3);
  await starter.next((value) => value.type === 'end');
  return { starter, started };
}

test('a client that starts a resumed run gets its end, and the worker then closes without answering a start sent after it', async (t) => {
  const { starter, started } = await endedResume(t);
  starter.send({ type: 'start', root: '/repo', id: 'late' });
  await expect(starter.next((value) => value.type === 'error')).rejects.toThrow(
    /the connection closed/,
  );
  await started.closed;
});

async function stalledWorker(
  t: TestContext,
  limits: { endSendMs?: number; maxBufferedBytes?: number },
) {
  vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
  const fake = fakeRuns();
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  const started = (await startWorker({
    root: '/repo',
    socketPath,
    lockPath: join(dir, 'w.lock'),
    version: '2.0.0',
    runRepo: fake.runRepo,
    ...limits,
  }))!;
  expect(started).toBeTruthy();
  t.onTestFinished(async () => {
    await started.close();
  });
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo' });
  await client.next((value) => runsOf(value) && value.runs['/repo']?.status === 'running');
  return { fake, dir, started, client };
}

const outputLine = `${'x'.repeat(1023)}\n`;

test('a worker whose run ends while a client stops reading exits and removes its socket and lock within the end time limit', async (t) => {
  const { fake, dir, started, client } = await stalledWorker(t, { endSendMs: 200 });
  client.pause();
  for (let count = 0; count < 2048; count += 1) {
    fake.controls().output!(outputLine);
  }
  const ended = Date.now();
  fake.finish(0);
  await started.closed;
  expect(Date.now() - ended < 2_000).toBeTruthy();
  expect(await readdir(dir)).toStrictEqual([]);
});

test('a worker disconnects a client that stops reading once its output buffer passes the limit, while another client keeps getting the output', async (t) => {
  const {
    fake,
    dir,
    client: stalled,
  } = await stalledWorker(t, {
    maxBufferedBytes: 64 * 1024,
  });
  const reading = await connect(t, join(dir, 'w.sock'));
  stalled.pause();
  for (let count = 0; count < 1024; count += 1) {
    fake.controls().output!(outputLine);
    await new Promise((resolve) => setImmediate(resolve));
  }
  fake.controls().output!('last line\n');
  await reading.next((value) => value.type === 'output' && value.text === 'last line\n');
  stalled.resume();
  await stalled.closed;
  await expect(
    stalled.next((value) => value.type === 'output' && value.text === 'last line\n'),
  ).rejects.toThrow(/the connection closed/);
});

test('a client that is still receiving the run end when a newer client connects gets the end before the worker closes for the upgrade', async (t) => {
  const { fake, dir, started, client: slow } = await stalledWorker(t, { endSendMs: 10_000 });
  slow.pause();
  for (let count = 0; count < 2048; count += 1) {
    fake.controls().output!(outputLine);
  }
  const newer = await connect(t, join(dir, 'w.sock'));
  fake.finish(0);
  await newer.next((value) => runsOf(value) && value.runs['/repo']?.status === 'finished');
  newer.send({ type: 'hello', version: '2.1.0' });
  newer.send({ type: 'stop', root: '/repo', after: 'never' as never, id: 'answered' });
  await newer.next((value) => value.type === 'error' && value.id === 'answered');
  slow.resume();
  expect(await slow.next((value) => value.type === 'end')).toStrictEqual({
    type: 'end',
    root: '/repo',
    code: 0,
  });
  await started.closed;
});
async function socketWorker(
  t: TestContext,
  options: Partial<Parameters<typeof startWorker>[0]> = {},
) {
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  const lockPath = join(dir, 'w.lock');
  const fake = fakeRuns();
  const started = (await startWorker({
    root: '/repo',
    socketPath,
    lockPath,
    version: '2.0.0',
    runRepo: fake.runRepo,
    versionCheck: versionCheck(0),
    idleMs: 60_000,
    ...options,
  }))!;
  expect(started).toBeTruthy();
  t.onTestFinished(async () => {
    await started.close();
  });
  return { dir, socketPath, lockPath, started, fake };
}

async function closedSoon(closed: Promise<number>, ms = 2_000): Promise<boolean> {
  return Promise.race([closed.then(() => true), sleep(ms).then(() => false)]);
}

for (const [what, remove] of [
  ['socket file', async ({ socketPath }: { socketPath: string; dir: string }) => rm(socketPath)],
  [
    'socket directory',
    async ({ dir }: { socketPath: string; dir: string }) =>
      rm(dir, { recursive: true, force: true }),
  ],
] as const) {
  test(`a worker whose ${what} is removed shuts down at once on the filesystem notification without waiting for the check timer`, async (t) => {
    const { socketPath, dir, lockPath, started } = await socketWorker(t, {
      socketCheckMs: 60_000,
    });
    const client = await connect(t, socketPath);
    await client.next(runsOf);
    await remove({ socketPath, dir });
    expect(await closedSoon(started.closed), `the worker stayed up after ${what} was removed`).toBe(
      true,
    );
    expect(existsSync(lockPath)).toBe(false);
  });
}

test('a worker whose socket directory gets unrelated changes keeps running and answering clients', async (t) => {
  const { socketPath, dir, started } = await socketWorker(t);
  const client = await connect(t, socketPath);
  await client.next(runsOf);
  await writeFile(join(dir, 'other.txt'), 'other\n');
  await mkdir(join(dir, 'subdir'));
  await sleep(200);
  expect(await closedSoon(started.closed, 100)).toBe(false);
  expect(await http(socketPath, 'GET')).toStrictEqual({ status: 426, body: 'Upgrade Required' });
  const another = await connect(t, socketPath);
  await another.next((value) => value.type === 'hello');
});

test('a worker whose socket notifications are unavailable detects a missing socket at its next check', async (t) => {
  vi.spyOn(fs, 'watch').mockImplementation((() => {
    throw new Error('watching is unavailable');
  }) as never);
  const { socketPath, lockPath, started } = await socketWorker(t, { socketCheckMs: 100 });
  const client = await connect(t, socketPath);
  await client.next(runsOf);
  await rm(socketPath);
  expect(await closedSoon(started.closed)).toBe(true);
  expect(existsSync(lockPath)).toBe(false);
});

async function replaceWorkerSocket(
  t: TestContext,
  oldOptions: Partial<Parameters<typeof startWorker>[0]>,
) {
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  const lockPath = join(dir, 'w.lock');
  const oldFake = fakeRuns();
  const old = (await startWorker({
    root: '/repo',
    socketPath,
    lockPath,
    version: '2.0.0',
    runRepo: oldFake.runRepo,
    versionCheck: versionCheck(0),
    idleMs: 60_000,
    ...oldOptions,
  }))!;
  expect(old).toBeTruthy();
  t.onTestFinished(async () => {
    await old.close();
  });
  const oldClient = await connect(t, socketPath);
  await oldClient.next(runsOf);
  await rename(lockPath, join(dir, 'old.lock'));
  const freshFake = fakeRuns();
  const fresh = (await startWorker({
    root: '/repo',
    socketPath,
    lockPath,
    version: '2.0.0',
    runRepo: freshFake.runRepo,
    versionCheck: versionCheck(0),
    idleMs: 60_000,
    ...oldOptions,
  }))!;
  expect(fresh).toBeTruthy();
  t.onTestFinished(async () => {
    await fresh.close();
  });
  const socketId = (await stat(socketPath)).ino;
  const lockText = await readFile(lockPath, 'utf8');
  expect(await closedSoon(old.closed)).toBe(true);
  expect((await stat(socketPath)).ino).toBe(socketId);
  expect(await readFile(lockPath, 'utf8')).toBe(lockText);
  const freshClient = await connect(t, socketPath);
  expect(await freshClient.next((value) => value.type === 'hello')).toStrictEqual({
    type: 'hello',
    version: '2.0.0',
  });
  expect(await closedSoon(fresh.closed, 100)).toBe(false);
}

test('a worker whose socket is replaced stops on the notification and leaves the replacement socket and lock usable', async (t) => {
  await replaceWorkerSocket(t, { socketCheckMs: 60_000 });
});

test('a worker whose socket notifications are unavailable detects a replaced socket at its next check without removing the replacement', async (t) => {
  vi.spyOn(fs, 'watch').mockImplementation((() => {
    throw new Error('watching is unavailable');
  }) as never);
  await replaceWorkerSocket(t, { socketCheckMs: 100 });
});

test('a worker whose socket notification is missed just after startup stops when its socket is replaced', async (t) => {
  vi.spyOn(fs, 'watch').mockImplementation((() => ({
    on: () => undefined,
    unref: () => undefined,
    close: () => undefined,
  })) as never);
  await replaceWorkerSocket(t, { socketCheckMs: 60_000 });
});

test('a worker whose socket disappears stops claiming, ends its agent, disconnects from the daemon and exits', async (t) => {
  const home = await tempDir();
  const previousHome = process.env['HOME'];
  process.env['HOME'] = home;
  t.onTestFinished(() => {
    if (previousHome === undefined) {
      delete process.env['HOME'];
    } else {
      process.env['HOME'] = previousHome;
    }
  });
  const daemonSocketPath = daemonPaths(home).socketPath;
  await mkdir(dirname(daemonSocketPath), { recursive: true, mode: 0o700 });
  const daemonServer = createHttpServer();
  const daemonSockets = new WebSocketServer({ server: daemonServer });
  let connected = (): void => undefined;
  let disconnected = (): void => undefined;
  const daemonConnected = new Promise<void>((resolve) => (connected = resolve));
  const daemonDisconnected = new Promise<void>((resolve) => (disconnected = resolve));
  daemonSockets.on('connection', (socket) => {
    connected();
    socket.on('close', disconnected);
  });
  await new Promise<void>((resolve) => daemonServer.listen(daemonSocketPath, resolve));
  t.onTestFinished(async () => {
    daemonSockets.close();
    daemonServer.closeAllConnections();
    await new Promise<void>((resolve) => daemonServer.close(() => resolve()));
  });
  let stopped = false;
  let command: Promise<RunResult> | undefined;
  let runControls: Parameters<typeof startWorker>[0]['runRepo'] extends (
    root: string,
    args: infer _args,
    controls: infer Controls,
  ) => unknown
    ? Controls
    : never;
  const fake = fakeRuns();
  const runRepo: typeof fake.runRepo = (_root, _args, controls) => {
    runControls = controls;
    onStop(() => {
      stopped = true;
    });
    command = run(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)']);
    return new Promise(() => undefined);
  };
  let log = '';
  const { socketPath, started } = await socketWorker(t, {
    runRepo,
    daemonLaunch: { command: process.execPath, args: ['-e', ''] },
    daemonRetryMs: 50,
    log: (text) => (log += text),
  });
  t.onTestFinished(async () => {
    await killChildren();
  });
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo' });
  await client.next((value) => value.type === 'runs' && value.runs['/repo']?.status === 'running');
  await Promise.race([
    daemonConnected,
    sleep(2_000).then(() => {
      throw new Error('the worker did not connect to the daemon');
    }),
  ]);
  await rm(socketPath);
  expect(await closedSoon(started.closed, 3_000)).toBe(true);
  expect(stopped).toBe(true);
  expect(runControls!.interrupts.afterIssue()).toBe(true);
  expect((await command!).code).not.toBe(0);
  expect(log).toMatch(/^\d\d:\d\d:\d\d worker\.exit reason=socket-lost code=0\n$/m);
  await Promise.race([
    daemonDisconnected,
    sleep(2_000).then(() => {
      throw new Error('the worker did not disconnect from the daemon');
    }),
  ]);
});
