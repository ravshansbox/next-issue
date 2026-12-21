import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs, { closeSync, existsSync, openSync, statSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { createServer as createHttpServer } from 'node:http';
import { createConnection, Server } from 'node:net';
import { dirname, join } from 'node:path';
import { type TestContext, test } from 'node:test';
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
import { sleep } from './helpers.mts';
import { issue, report } from './loop-harness.mts';
import { tempDir } from './temp-dir.mts';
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
  assert.deepEqual(await client.next((value) => value.type === 'hello'), {
    type: 'hello',
    version: '2.0.0',
  });
  assert.deepEqual(await client.next(runsOf), { type: 'runs', runs: {} });
});

for (const folder of ['My Проекты app', 'a#b?c:d']) {
  test(`a client that connects to a worker in a folder named ${folder} gets the runs`, async (t) => {
    const fake = fakeRuns();
    const { socketPath } = await worker(t, fake, '2.0.0', folder);
    const client = await connect(t, socketPath);
    assert.deepEqual(await client.next(runsOf), { type: 'runs', runs: {} });
  });
}

test('a user who starts the worker is the only user who can open its socket file', async (t) => {
  const { socketPath } = await worker(t, fakeRuns());
  assert.equal((await stat(socketPath)).mode & 0o777, 0o600);
});

test('a worker that starts under an open umask never leaves its socket file open to others', async (t) => {
  const before = process.umask(0);
  t.after(() => process.umask(before));
  const modes: number[] = [];
  const listen = Server.prototype.listen;
  t.mock.method(Server.prototype, 'listen', function (this: Server, ...args: unknown[]) {
    const result = listen.apply(this, args as Parameters<typeof listen>);
    if (typeof args[0] === 'string') {
      modes.push(statSync(args[0]).mode & 0o777);
    }
    return result;
  });
  await worker(t, fakeRuns());
  assert.deepEqual(modes, [0o600]);
  assert.equal(process.umask(0), 0);
});

test('a client that starts a run sees the run going in every client', async (t) => {
  const fake = fakeRuns();
  const { socketPath } = await worker(t, fake);
  const starter = await connect(t, socketPath);
  const watcher = await connect(t, socketPath);
  await watcher.next(runsOf);
  starter.send({ type: 'start', root: '/repo' });
  await watcher.next((value) => value.type === 'runs' && value.runs['/repo']?.status === 'running');
  assert.equal(fake.calls[0]!.root, '/repo');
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
  assert.equal(answer.type === 'runs' && answer.runs['/repo']?.status, 'running');
  assert.equal(fake.calls.length, 1);
});

test('a client that starts a run with --hunt on gets a run that hunts and watches', async (t) => {
  const fake = fakeRuns();
  const { socketPath } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo', args: ['--hunt', 'on'] });
  await client.next((value) => value.type === 'runs' && value.runs['/repo'] !== undefined);
  assert.equal(fake.calls[0]!.args.hunt, true);
  assert.equal(fake.calls[0]!.args.watch, true);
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
    assert.equal(runs.type === 'runs' && runs.runs['/repo']!.watching, watching);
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
  assert.equal(controls.hunting?.on(), true);
  client.send({ type: 'hunt', root: '/repo', on: false });
  const off = await client.next(huntingIs(false));
  assert.equal(controls.hunting?.on(), false);
  assert.equal(off.type === 'runs' && off.runs['/repo']!.status, 'running');
  const changed = controls.hunting!.changed();
  client.send({ type: 'hunt', root: '/repo', on: true });
  await client.next(huntingIs(true));
  assert.equal(changed.aborted, true);
  assert.equal(controls.hunting?.on(), true);
  assert.equal(fake.calls.length, 1);
  assert.equal(controls.interrupts.afterIssue(), false);
});

test('a client that starts a run with --watch alone sees hunting off, and can switch it on', async (t) => {
  const fake = fakeRuns();
  const { socketPath } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo', args: ['--watch', 'on'] });
  await client.next(huntingIs(false));
  assert.equal(fake.controls().hunting?.on(), false);
  client.send({ type: 'hunt', root: '/repo', on: true });
  await client.next(huntingIs(true));
  assert.equal(fake.controls().hunting?.on(), true);
});

test('a client that switches hunting on for a run that does not watch sees the run watch and hunt, with no restart', async (t) => {
  const fake = fakeRuns();
  const { socketPath } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo', args: [] });
  await client.next(huntingIs(false));
  client.send({ type: 'hunt', root: '/repo', on: true });
  const on = await client.next(huntingIs(true));
  assert.equal(on.type === 'runs' && on.runs['/repo']!.watching, true);
  assert.equal(fake.controls().hunting?.on(), true);
  assert.equal(fake.controls().watching?.on(), true);
  assert.equal(fake.calls.length, 1);
});

const watchingIs = (on: boolean) => (value: WorkerMessage) =>
  value.type === 'runs' && value.runs['/repo']?.watching === on;

test('a client that starts a run with --watch off gets a run that neither watches nor hunts, and can switch watching on and off with no restart', async (t) => {
  const fake = fakeRuns();
  const { socketPath } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo', args: ['--watch', 'off'] });
  const started = await client.next(watchingIs(false));
  assert.equal(started.type === 'runs' && started.runs['/repo']!.hunting, false);
  const controls = fake.controls();
  assert.equal(controls.watching?.on(), false);
  client.send({ type: 'watch', root: '/repo', on: true });
  const on = await client.next(watchingIs(true));
  assert.equal(controls.watching?.on(), true);
  assert.equal(on.type === 'runs' && on.runs['/repo']!.status, 'running');
  const changed = controls.watching!.changed();
  client.send({ type: 'watch', root: '/repo', on: false });
  await client.next(watchingIs(false));
  assert.equal(changed.aborted, true);
  assert.equal(controls.watching?.on(), false);
  assert.equal(fake.calls.length, 1);
  assert.equal(controls.interrupts.afterIssue(), false);
});

test('a client that switches watching off for a run that hunts sees hunting turn off too', async (t) => {
  const fake = fakeRuns();
  const { socketPath } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo', args: ['--hunt', 'on'] });
  await client.next(huntingIs(true));
  client.send({ type: 'watch', root: '/repo', on: false });
  const off = await client.next(watchingIs(false));
  assert.equal(off.type === 'runs' && off.runs['/repo']!.hunting, false);
  assert.equal(fake.controls().hunting?.on(), false);
  assert.equal(fake.controls().watching?.on(), false);
});

test('a client that switches watching with no run going gets an error and no run starts', async (t) => {
  const fake = fakeRuns();
  const { socketPath } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'watch', root: '/repo', on: true });
  assert.deepEqual(await client.next((value) => value.type === 'error'), {
    type: 'error',
    root: '/repo',
    message: 'no run is going in this repository',
  });
  assert.equal(fake.calls.length, 0);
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
  assert.deepEqual(errors, [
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
    [['--once'], 'Unknown argument: `--once`'],
    [['--json'], 'Unknown argument: `--json`'],
    [['--max', '1'], 'Unknown argument: `--max`'],
    [['--reset'], 'Unknown argument: `--reset`'],
    [['--verbose'], 'Unknown argument: `--verbose`'],
    [['--quiet'], 'Unknown argument: `--quiet`'],
    [['--force'], 'Unknown argument: `--force`'],
    [['--help'], '`start` does not take `--help`'],
    [['--version'], '`start` does not take `--version`'],
    [['--merge'], 'Unknown argument: `--merge`'],
  ] as const) {
    client.send({ type: 'start', root: '/repo', args: [...args] });
    assert.deepEqual(await client.next((value) => value.type === 'error'), {
      type: 'error',
      root: '/repo',
      message,
    });
  }
  assert.equal(fake.calls.length, 0);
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
  assert.equal(controls.interrupts.afterIssue(), true);
  assert.equal(controls.interrupts.afterRound(), false);
  assert.equal(await asleep, false);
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
  assert.equal(ended.type === 'runs' && ended.runs['/repo']?.status, 'failed');
  assert.equal(ended.type === 'runs' && ended.runs['/repo']?.error, 'gh failed');
});

test('a client that stops a run after the round sees each issue stop after its round and the run end as stopped', async (t) => {
  const { fake, client } = await startedRun(t);
  const controls = fake.controls();
  client.send({ type: 'stop', root: '/repo', after: 'round' });
  await client.next(stopping);
  assert.equal(controls.interrupts.afterIssue(), true);
  assert.equal(controls.interrupts.afterRound(), true);
  fake.finish();
  await client.next(stoppedRun);
});

test('a client that asks for an earlier stop point gets it, and a later one changes nothing', async (t) => {
  const { fake, client } = await startedRun(t);
  const controls = fake.controls();
  client.send({ type: 'stop', root: '/repo', after: 'issue' });
  await client.next(stopping);
  assert.equal(controls.interrupts.afterRound(), false);
  client.send({ type: 'stop', root: '/repo', after: 'round' });
  for (let left = 100; left > 0 && !controls.interrupts.afterRound(); left -= 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(controls.interrupts.afterRound(), true);
  client.send({ type: 'stop', root: '/repo', after: 'issue' });
  client.send({ type: 'stop', root: '/repo' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(controls.interrupts.afterRound(), true);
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
  assert.notEqual((await command!).code, 0);
  assert.equal(agentStopped, true);
  assert.equal(await later, 'The run stopped.');
  assert.equal(fake.controls().interrupts.afterRound(), true);
  assert.equal((await outside).code, 0);
  const another = await connect(t, socketPath);
  await another.next((value) => value.type === 'hello');
  fake.finish();
  await client.next(stoppedRun);
});

test('a client that stops a run with an unknown point gets an error and the run goes on', async (t) => {
  const { fake, client } = await startedRun(t);
  client.send({ type: 'stop', root: '/repo', after: 'tool' } as never);
  assert.deepEqual(await client.next((value) => value.type === 'error'), {
    type: 'error',
    root: '/repo',
    message: '`stop` does not take `--after tool`',
  });
  assert.equal(fake.controls().interrupts.afterIssue(), false);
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
    assert.deepEqual(await client.next((reply) => reply.type === 'error'), {
      type: 'error',
      root: value.root,
      message: 'the worker serves /repo only',
    });
  }
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.controls().interrupts.afterIssue(), false);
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
  assert.deepEqual(await client.next((value) => value.type === 'error'), AFTER_ERROR);
  assert.equal(fake.calls.length, 0);
  const another = await connect(t, socketPath);
  assert.deepEqual(await another.next(runsOf), { type: 'runs', runs: {} });
});

test('a client that asks for the questions or the upcoming issues gets no reply, as for any unknown message, and the worker keeps answering', async (t) => {
  const { socketPath } = await worker(t, fakeRuns());
  const client = await connect(t, socketPath);
  for (const type of ['questions', 'upcoming', 'unknown']) {
    client.send({ type, root: '/repo' } as never);
  }
  client.send(AFTER);
  assert.deepEqual(
    await client.next((value) => value.type !== 'hello' && value.type !== 'runs'),
    AFTER_ERROR,
  );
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
  assert.equal(runs.type === 'runs' && runs.runs['/repo']?.status, 'running');
  assert.equal(fake.controls().interrupts.afterIssue(), false);
});

test('a client that sends a hello with no version or a version that is not a string gets an error that names the version', async (t) => {
  const { socketPath } = await worker(t, fakeRuns());
  const client = await connect(t, socketPath);
  for (const hello of [{ type: 'hello' }, { type: 'hello', version: 5 }]) {
    client.send(hello as never);
    const reply = await client.next((value) => value.type === 'error');
    assert.deepEqual(reply, {
      type: 'error',
      root: '/repo',
      message: 'a hello message needs its version as a string',
    });
  }
});

test('a second worker does not start while the first one holds the lock', async (t) => {
  const fake = fakeRuns();
  const { socketPath, lockPath } = await worker(t, fake);
  assert.equal(
    await startWorker({
      root: '/repo',
      socketPath,
      lockPath,
      version: '2.0.0',
      runRepo: fake.runRepo,
      lockWaitMs: 0,
    }),
    undefined,
  );
});

test('a worker takes over a lock that holds only the process id of a live process', async (t) => {
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  const lockPath = join(dir, 'w.lock');
  const other = spawn('sleep', ['30']);
  t.after(() => other.kill('SIGKILL'));
  await writeFile(lockPath, `${other.pid}\n`);
  const started = await startWorker({
    root: '/repo',
    socketPath,
    lockPath,
    version: '2.0.0',
    runRepo: fakeRuns().runRepo,
    lockWaitMs: 0,
  });
  assert.ok(started);
  t.after(() => started.close());
  await connect(t, socketPath);
});

test('a worker started while the last one closes takes the lock once it is released', async (t) => {
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  const lockPath = join(dir, 'w.lock');
  await writeFile(lockPath, `${process.pid} ${await processStart(process.pid)}\n`);
  setTimeout(() => void rm(lockPath, { force: true }), 100);
  const started = await startWorker({
    root: '/repo',
    socketPath,
    lockPath,
    version: '2.0.0',
    runRepo: fakeRuns().runRepo,
  });
  assert.ok(started);
  t.after(() => started.close());
  await connect(t, socketPath);
});

test('a worker that no client connects to closes and removes its socket and lock', async () => {
  const dir = await tempDir();
  const started = await startWorker({
    root: '/repo',
    socketPath: join(dir, 'w.sock'),
    lockPath: join(dir, 'w.lock'),
    version: '2.0.0',
    runRepo: fakeRuns().runRepo,
    idleMs: 50,
  });
  assert.ok(started);
  await started.closed;
  assert.deepEqual(await readdir(dir), []);
});

test('a worker that no client connects to writes worker.exit with reason idle and code 0 when it closes', async () => {
  const dir = await tempDir();
  let log = '';
  const started = await startWorker({
    root: '/repo',
    socketPath: join(dir, 'w.sock'),
    lockPath: join(dir, 'w.lock'),
    version: '2.0.0',
    runRepo: fakeRuns().runRepo,
    idleMs: 50,
    log: (text) => (log += text),
  });
  assert.ok(started);
  await started.closed;
  assert.match(log, /^\d\d:\d\d:\d\d worker\.exit reason=idle code=0\n$/m);
});

test('a worker that closes for a newer client writes worker.exit with reason upgrade, code 0 and the newer version', async (t) => {
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  let log = '';
  const started = await startWorker({
    root: '/repo',
    socketPath,
    lockPath: join(dir, 'w.lock'),
    version: '2.0.0',
    runRepo: fakeRuns().runRepo,
    log: (text) => (log += text),
  });
  assert.ok(started);
  const client = await connect(t, socketPath);
  client.send({ type: 'hello', version: '2.1.0' });
  await started.closed;
  assert.match(log, /^\d\d:\d\d:\d\d worker\.exit reason=upgrade code=0 to=2\.1\.0\n$/m);
});

test('a client that sends an HTTP request to the worker gets 426 Upgrade Required and no next-issue answer', async (t) => {
  const { socketPath } = await worker(t, fakeRuns());
  assert.deepEqual(await http(socketPath, 'GET'), { status: 426, body: 'Upgrade Required' });
  assert.deepEqual(
    await http(socketPath, 'POST', JSON.stringify({ type: 'start', root: '/repo' })),
    {
      status: 426,
      body: 'Upgrade Required',
    },
  );
});

test('a worker that gets HTTP requests and no client connection closes after the idle time', async () => {
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  const started = await startWorker({
    root: '/repo',
    socketPath,
    lockPath: join(dir, 'w.lock'),
    version: '2.0.0',
    runRepo: fakeRuns().runRepo,
    idleMs: 200,
  });
  assert.ok(started);
  let closed = false;
  void started.closed.then(() => {
    closed = true;
  });
  for (let count = 0; count < 20 && !closed; count += 1) {
    await http(socketPath, 'GET').catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(closed, true);
  assert.deepEqual(await readdir(dir), []);
});

test('a worker takes over the lock and the socket file that a dead worker left', async (t) => {
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  const lockPath = join(dir, 'w.lock');
  await writeFile(lockPath, '999999999\n');
  await writeFile(socketPath, '');
  const started = await startWorker({
    root: '/repo',
    socketPath,
    lockPath,
    version: '2.0.0',
    runRepo: fakeRuns().runRepo,
  });
  assert.ok(started);
  t.after(() => started.close());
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
  t.after(() =>
    Promise.all(
      results.map((result) => (result.status === 'fulfilled' ? result.value?.close() : undefined)),
    ),
  );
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
  assert.deepEqual(outcomes(results), [...Array(7).fill('refused'), 'started']);
  await connect(t, join(dir, 'w.sock'));
});

test('workers that start together with no lock file end with one worker that listens', async (t) => {
  const dir = await tempDir();
  const results = await startTogetherInProcess(t, dir, 8);
  assert.deepEqual(outcomes(results), [...Array(7).fill('refused'), 'started']);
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
  assert.equal(seen.has(''), false);
});

test('a worker that closes leaves the socket and lock files that another worker owns', async (t) => {
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  const lockPath = join(dir, 'w.lock');
  const started = await startWorker({
    root: '/repo',
    socketPath,
    lockPath,
    version: '2.0.0',
    runRepo: fakeRuns().runRepo,
  });
  assert.ok(started);
  const other = spawn('sleep', ['30']);
  t.after(() => other.kill('SIGKILL'));
  const otherLock = `${other.pid} ${await processStart(other.pid!)}\n`;
  await rm(lockPath);
  await writeFile(lockPath, otherLock);
  await rm(socketPath);
  await writeFile(socketPath, '');
  await started.close();
  assert.equal(await readFile(lockPath, 'utf8'), otherLock);
  assert.ok(await stat(socketPath));
});

function exists(code: string): Error {
  return Object.assign(new Error(code), { code });
}

async function withFs(t: TestContext, mocks: Record<string, (...args: never[]) => unknown>) {
  for (const [name, implementation] of Object.entries(mocks)) {
    t.mock.method(fsPromises, name as keyof typeof fsPromises, implementation as never);
  }
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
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
  assert.equal(await lock(lockPath, 0), undefined);
  assert.equal(await readFile(lockPath, 'utf8'), otherLock);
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
  assert.equal(await readFile(breakPath, 'utf8').catch(() => 'missing'), otherBreak);
  await rm(breakPath);
  assert.ok(await taking);
});

test('a worker takes over an empty lock file that a worker which crashed while writing it left', async () => {
  const lockPath = join(await tempDir(), 'w.lock');
  await writeFile(lockPath, '');
  const taking = lock(lockPath, 0);
  const timeout = new Promise((resolve) => setTimeout(resolve, 2000, 'still waiting'));
  const result = await Promise.race([taking, timeout]);
  assert.notEqual(result, 'still waiting');
  assert.ok(result);
  assert.equal(
    await readFile(lockPath, 'utf8'),
    `${process.pid} ${await processStart(process.pid)}\n`,
  );
});

test('a worker that cannot read its own start time gets an error and leaves no lock file', async () => {
  const lockPath = join(await tempDir(), 'w.lock');
  await assert.rejects(
    lock(lockPath, 0, async () => undefined),
    {
      message: 'cannot read the start time of this process',
    },
  );
  await assert.rejects(stat(lockPath), { code: 'ENOENT' });
});

test('a worker takes over the lock when its process id now belongs to a process that is not a worker', async (t) => {
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  const lockPath = join(dir, 'w.lock');
  const other = spawn('sleep', ['30']);
  t.after(() => other.kill('SIGKILL'));
  await writeFile(lockPath, `${other.pid} Thu Jan  1 00:00:00 1970\n`);
  const started = await startWorker({
    root: '/repo',
    socketPath,
    lockPath,
    version: '2.0.0',
    runRepo: fakeRuns().runRepo,
    lockWaitMs: 0,
  });
  assert.ok(started);
  t.after(() => started.close());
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
    t.after(() => child.kill('SIGKILL'));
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
    assert.deepEqual(results.sort(), ['refused', 'serving'], `stale lock: ${stale}`);
    const client = await connect(t, join(dir, 'w.sock'));
    assert.deepEqual(await client.next(runsOf), { type: 'runs', runs: {} });
  }
});

test('a worker that closes leaves a lock file that another worker in the same process took', async () => {
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  const lockPath = join(dir, 'w.lock');
  const started = await startWorker({
    root: '/repo',
    socketPath,
    lockPath,
    version: '2.0.0',
    runRepo: fakeRuns().runRepo,
    idleMs: 50,
  });
  assert.ok(started);
  await writeFile(join(dir, 'other.lock'), `${process.pid} ${await processStart(process.pid)}\n`);
  await rename(join(dir, 'other.lock'), lockPath);
  await started.closed;
  assert.deepEqual(await readdir(dir), ['w.lock']);
});

async function spawnWorker(t: TestContext, script: string) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  t.after(() => child.kill('SIGKILL'));
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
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
    `import { serve } from ${JSON.stringify(SERVE)}; await serve(${JSON.stringify(root)});`,
  );
}

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
  test(`a worker that gets ${signal} leaves a socket and lock file that are not its own`, async (t) => {
    const root = await tempDir();
    const { socketPath, lockPath } = workerPaths(root);
    const { child, exited } = await servingWorker(t, root);
    const dir = dirname(lockPath);
    await writeFile(join(dir, 'other.sock'), '');
    await rename(join(dir, 'other.sock'), socketPath);
    await writeFile(join(dir, 'other.lock'), `${child.pid} ${await processStart(child.pid!)}\n`);
    await rename(join(dir, 'other.lock'), lockPath);
    child.kill(signal);
    await exited;
    assert.deepEqual((await readdir(dir)).sort(), ['worker.lock', 'worker.sock']);
  });
}

const SIGNAL_CODES = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;

for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
  test(`a worker that gets ${signal} writes worker.exit with reason ${signal} and code ${SIGNAL_CODES[signal]}`, async (t) => {
    const { child, exited, output } = await servingWorker(t, await tempDir());
    child.kill(signal);
    await exited;
    assert.match(
      output(),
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

async function stubbornWorker(t: TestContext, onUser = '', stopGraceMs?: number) {
  const root = await tempDir();
  const pidFile = join(root, 'command.pid');
  const laterFile = join(root, 'later.pid');
  const command = `trap '' INT TERM HUP; echo $$ > ${pidFile}; while :; do sleep 0.2; done`;
  const later = `echo $$ > ${laterFile}; sleep 600`;
  const agent = `void withRunChildren(runChildren(), async () => { void run('bash', ['-c', ${JSON.stringify(command)}], { timeoutMs: 120000 }); await new Promise((resolve) => onStop(resolve)); await run('bash', ['-c', ${JSON.stringify(later)}]); }).catch(() => undefined);`;
  const { child, exited, output } = await spawnWorker(
    t,
    `import { serve } from ${JSON.stringify(SERVE)}; import { run } from ${JSON.stringify(EXEC)}; import { onStop, runChildren, withRunChildren } from ${JSON.stringify(CHILDREN)}; const serving = serve(${JSON.stringify(root)}, undefined, ${stopGraceMs}); process.on('SIGUSR2', () => { ${onUser} }); while (process.listenerCount('SIGTERM') === 0) { await new Promise((resolve) => setTimeout(resolve, 10)); } ${agent} await serving;`,
  );
  let pid = 0;
  while (pid === 0) {
    pid = Number(await readFile(pidFile, 'utf8').catch(() => '0'));
  }
  t.after(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (error) {
      if (!hasCode(error, 'ESRCH')) {
        throw error;
      }
    }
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
  assert.equal(result.code, 1);
  assert.equal(result.commandAlive, false);
  assert.equal(result.lockLeft, false);
  assert.equal(result.socketLeft, false);
  assert.match(result.output, /worker boom/);
});

test('a worker that crashes writes worker.exit with reason crash, code 1 and the error, then the stack on the lines below', async (t) => {
  const result = await crashWithStubbornCommand(t, "throw new Error('worker boom');");
  assert.match(
    result.output,
    /^\d\d:\d\d:\d\d worker\.exit reason=crash code=1 error=worker boom\nError: worker boom\n {4}at /m,
  );
  assert.doesNotMatch(result.output, /worker crashed/);
});

test('a worker that leaves a promise rejection unhandled while a command runs kills the command, prints the error, removes its lock and socket files and exits with code 1', async (t) => {
  const result = await crashWithStubbornCommand(
    t,
    "void Promise.reject(new Error('worker boom'));",
  );
  assert.equal(result.code, 1);
  assert.equal(result.commandAlive, false);
  assert.equal(result.lockLeft, false);
  assert.equal(result.socketLeft, false);
  assert.match(result.output, /worker boom/);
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
    `import { serve } from ${JSON.stringify(SERVE)}; import { REVIEWING, runAgent } from ${JSON.stringify(AGENTS)}; import { Recorder } from ${JSON.stringify(OBSERVE)}; import { runChildren, withRunChildren } from ${JSON.stringify(CHILDREN)}; const serving = serve(${JSON.stringify(root)}); process.on('SIGUSR2', () => { throw new Error('worker boom'); }); const recorder = await Recorder.create(${JSON.stringify(root)}); void withRunChildren(runChildren(), () => runAgent(recorder, { ...${JSON.stringify(request)}, profile: REVIEWING })).catch(() => undefined); await serving;`,
  );
  let pid = 0;
  while (pid === 0) {
    pid = Number(await readFile(pidFile, 'utf8').catch(() => '0'));
  }
  t.after(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (error) {
      if (!hasCode(error, 'ESRCH')) {
        throw error;
      }
    }
  });
  child.kill('SIGUSR2');
  assert.equal(await exited, 1);
  const deadline = Date.now() + 2000;
  while (alive(pid) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(alive(pid), false);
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
  assert.match(output(), /^\d\d:\d\d:\d\d worker\.error error=accept EMFILE\n/m);
  assert.equal(child.exitCode, null);
  assert.equal(alive(pid), true);
  const client = await connect(t, workerPaths(root).socketPath);
  assert.equal((await client.next(runsOf)).type, 'runs');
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
      assert.equal(commandAlive, false);
      assert.equal(laterStarted, false);
      assert.ok(elapsed > 1_900 && elapsed < 3_000, `took ${elapsed} ms`);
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
  assert.deepEqual(errors, [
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
  t.after(() => second?.close());
  assert.equal(second, undefined);
  process.kill(-pid, 'SIGKILL');
  await exited;
  const left = await readdir(dirname(lockPath));
  assert.equal(left.includes('worker.lock'), false);
  assert.equal(left.includes('worker.sock'), false);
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
    `import { serve } from ${JSON.stringify(SERVE)}; import { run } from ${JSON.stringify(EXEC)}; import { evenWhenStopped, runChildren, withRunChildren } from ${JSON.stringify(CHILDREN)}; const serving = serve(${JSON.stringify(root)}); while (process.listenerCount('SIGTERM') === 0) { await new Promise((resolve) => setTimeout(resolve, 10)); } ${runs} await serving;`,
  );
  while ((await readFile(pidFile, 'utf8').catch(() => '')) === '') {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  child.kill('SIGTERM');
  await exited;
  const { lockPath } = workerPaths(root);
  assert.equal(existsSync(done), true);
  assert.equal((await readdir(dirname(lockPath))).includes('worker.lock'), false);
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
    assert.equal(cleanupAlive, false);
    assert.equal((await readdir(dirname(lockPath))).includes('worker.lock'), false);
  },
);

test('a worker removes the draft files that a dead worker left', async () => {
  const dir = await tempDir();
  const draft = join(dir, `w.lock.999999999.${randomUUID()}`);
  const guardDraft = join(dir, `w.lock.break.999999999.${randomUUID()}`);
  await writeFile(draft, '');
  await writeFile(guardDraft, '');
  await writeFile(join(dir, '~w'), '');
  const started = await startWorker({
    root: '/repo',
    socketPath: join(dir, 'w.sock'),
    lockPath: join(dir, 'w.lock'),
    version: '2.0.0',
    runRepo: fakeRuns().runRepo,
    idleMs: 50,
  });
  assert.ok(started);
  await started.closed;
  assert.deepEqual(await readdir(dir), []);
});

test('a worker that cannot publish its socket rejects and leaves no lock file and no listening socket', async (t) => {
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  await mkdir(join(socketPath, 'taken'), { recursive: true });
  const servers: Server[] = [];
  const listen = Server.prototype.listen;
  t.mock.method(Server.prototype, 'listen', function (this: Server, ...args: unknown[]) {
    servers.push(this);
    return listen.apply(this, args as Parameters<typeof listen>);
  });
  await assert.rejects(
    startWorker({
      root: '/repo',
      socketPath,
      lockPath: join(dir, 'w.lock'),
      version: '2.0.0',
      runRepo: fakeRuns().runRepo,
    }),
  );
  assert.deepEqual(await readdir(dir), ['w.sock']);
  assert.deepEqual(
    servers.map((server) => server.listening),
    [false],
  );
});

test('a worker that cannot publish its socket nor remove its draft rejects and leaves no lock file and no listening socket', async (t) => {
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  await mkdir(join(socketPath, 'taken'), { recursive: true });
  const servers: Server[] = [];
  const listen = Server.prototype.listen;
  t.mock.method(Server.prototype, 'listen', function (this: Server, ...args: unknown[]) {
    servers.push(this);
    return listen.apply(this, args as Parameters<typeof listen>);
  });
  const realRm = fsPromises.rm;
  await withFs(t, {
    rm: async (path: string, options: Parameters<typeof realRm>[1]) => {
      if (path === join(dir, '~w') && servers.length > 0) {
        throw new Error('draft removal failed');
      }
      return realRm(path, options);
    },
  });
  await assert.rejects(
    startWorker({
      root: '/repo',
      socketPath,
      lockPath: join(dir, 'w.lock'),
      version: '2.0.0',
      runRepo: fakeRuns().runRepo,
    }),
  );
  assert.equal(existsSync(join(dir, 'w.lock')), false);
  assert.deepEqual(
    servers.map((server) => server.listening),
    [false],
  );
});

test('a worker that cannot listen on its socket rejects and leaves no lock file', async (t) => {
  const dir = await tempDir();
  t.mock.method(Server.prototype, 'listen', function (this: Server) {
    process.nextTick(() => this.emit('error', new Error('listen failed')));
    return this;
  });
  await assert.rejects(
    startWorker({
      root: '/repo',
      socketPath: join(dir, 'w.sock'),
      lockPath: join(dir, 'w.lock'),
      version: '2.0.0',
      runRepo: fakeRuns().runRepo,
    }),
    /listen failed/,
  );
  assert.deepEqual(await readdir(dir), []);
});

test('a worker whose socket path is as long as the system allows starts and runs a client', async (t) => {
  const longest = process.platform === 'linux' ? 107 : 103;
  const padding = longest - Buffer.byteLength(join(await tempDir(), 'a', 'w.sock')) + 1;
  const { socketPath } = await worker(t, fakeRuns(), '2.0.0', 'a'.repeat(padding));
  assert.equal(Buffer.byteLength(socketPath), longest);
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
  assert.equal(fake.controls().interrupts.afterIssue(), false);
  assert.equal(fake.calls.length, 1);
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
  assert.equal(asked.type === 'runs' && asked.runs['/repo']!.status, 'stopping');
  assert.deepEqual(asked.type === 'runs' && asked.runs['/repo']!.upgrade, {
    from: '2.0.0',
    to: '2.1.0',
  });
  assert.equal(controls.interrupts.afterIssue(), true);
  assert.equal(controls.interrupts.afterRound(), false);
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
  assert.equal(fake.controls().interrupts.afterIssue(), true);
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
  assert.equal(dropped.type === 'runs' && dropped.runs['/repo']!.status, 'stopping');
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
  assert.equal(dropped.type === 'runs' && dropped.runs['/repo']!.watching, false);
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
  assert.deepEqual(processed, [1, 2]);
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
  assert.equal(ended.type === 'runs' && ended.runs['/repo']!.status, 'finished');
  assert.equal(ended.type === 'runs' && ended.runs['/repo']!.upgrade, undefined);
  assert.deepEqual(processed, [1, 2]);
  await started.closed;
});

async function clockedWorker(t: TestContext, registry: string, clock: Clock) {
  const fake = fakeRuns();
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  const started = await startWorker({
    root: '/repo',
    socketPath,
    lockPath: join(dir, 'w.lock'),
    version: '2.0.0',
    runRepo: (root, args, controls) => fake.runRepo(root, args, controls),
    registry,
    npmClock: clock,
  });
  assert.ok(started);
  t.after(() => started.close());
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
  assert.deepEqual(asks, [1, 2, 2, 3]);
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
  assert.deepEqual(asks, [1, 2, 2, 3]);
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
  assert.equal(ended.type === 'runs' && ended.runs['/repo']!.status, 'finished');
  assert.deepEqual(pass.processed, [1, 2, 3]);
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
  assert.deepEqual(pass.processed, [1, 2]);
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
  assert.equal(stopping.type === 'runs' && stopping.runs['/repo']!.status, 'stopping');
  assert.equal(fake.controls().interrupts.afterIssue(), true);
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
  assert.equal(resumed.type === 'runs' && resumed.runs['/repo']!.watching, true);
  fake.finish();
  const ended = await client.next(stoppedRun);
  assert.deepEqual(ended.type === 'runs' && ended.runs['/repo']!.upgrade, {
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
  const started = await startWorker({
    root: '/repo',
    socketPath,
    lockPath: join(dir, 'w.lock'),
    version: '2.0.0',
    runRepo: fake.runRepo,
    versionCheck: versionCheck(0),
    log: (text) => (log += text),
    ...options,
  });
  assert.ok(started);
  t.after(() => started.close());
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
  assert.match(
    workerLog(),
    /the run log .*run\.jsonl cannot be written \(.*\); the run goes on without it/,
  );
  client.send({ type: 'watch', root: '/repo', on: false });
  await client.next(watchingIs(false));
  assert.equal(workerLog().match(/cannot be written/g)?.length, 1);
  assert.deepEqual(await runKinds(), []);
  fake.finish();
  await started.closed;
});

test('a worker that meets a newer client during a watching run writes worker.upgrade with the old and new version to the run log and its own log', async (t) => {
  const { fake, started, client, runKinds, workerLog } = await loggedRun(t);
  client.send({ type: 'hello', version: '2.1.0' });
  await client.next(upgrading);
  const records = await runKinds();
  assert.deepEqual(
    records.map(({ kind, from, to, runId }) => ({ kind, from, to, runId })),
    [{ kind: 'worker.upgrade', from: '2.0.0', to: '2.1.0', runId: 'r' }],
  );
  assert.match(workerLog(), /^\d\d:\d\d:\d\d worker\.upgrade from=2\.0\.0 to=2\.1\.0\n/m);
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
  assert.deepEqual(asked.type === 'runs' && asked.runs['/repo']!.upgrade, {
    from: '2.0.0',
    to: '2.2.0',
    resumes: true,
  });
  const records = await runKinds();
  assert.deepEqual(
    records.map(({ kind, from, to, runId }) => ({ kind, from, to, runId })),
    [
      { kind: 'worker.upgrade', from: '2.0.0', to: '2.1.0', runId: 'r' },
      { kind: 'worker.upgrade', from: '2.0.0', to: '2.2.0', runId: 'r' },
    ],
  );
  assert.match(
    workerLog(),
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
  assert.deepEqual(asked.type === 'runs' && asked.runs['/repo']!.upgrade, {
    from: '2.0.0',
    to: '2.2.0',
  });
  assert.deepEqual(checked, []);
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
  assert.deepEqual(asked.type === 'runs' && asked.runs['/repo']!.upgrade, {
    from: '2.0.0',
    to: '2.2.0',
    resumes: true,
  });
  assert.deepEqual(checked, ['2.2.0']);
  const records = await runKinds();
  assert.deepEqual(
    records.map(({ kind, from, to, runId }) => ({ kind, from, to, runId })),
    [
      { kind: 'worker.upgrade', from: '2.0.0', to: '2.1.0', runId: 'r' },
      { kind: 'worker.upgrade', from: '2.0.0', to: '2.2.0', runId: 'r' },
    ],
  );
  assert.match(
    workerLog(),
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
  assert.deepEqual(checked, []);
  const observer = await connect(t, socketPath);
  const observed = await observer.next(runsOf);
  assert.deepEqual(observed.type === 'runs' && observed.runs['/repo']!.upgrade, {
    from: '2.0.0',
    to: '2.1.0',
    resumes: true,
  });
  await observer.close();
  const records = await runKinds();
  assert.deepEqual(
    records.map(({ kind, from, to, runId }) => ({ kind, from, to, runId })),
    [{ kind: 'worker.upgrade', from: '2.0.0', to: '2.1.0', runId: 'r' }],
  );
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
  assert.deepEqual(
    (await runKinds()).map(({ kind }) => kind),
    ['worker.upgrade', 'worker.upgrade-cancelled'],
  );
  assert.match(workerLog(), /^\d\d:\d\d:\d\d worker\.upgrade-cancelled\n/m);
  fake.finish();
  await started.closed;
});

test('a person who starts with --watch off while the run stops for an upgrade finds worker.upgrade-cancelled in the run log and the worker log', async (t) => {
  const { fake, started, client, runKinds, workerLog } = await loggedRun(t);
  client.send({ type: 'hello', version: '2.1.0' });
  await client.next(upgrading);
  client.send({ type: 'start', root: '/repo', args: ['--watch', 'off'] });
  await client.next(watchingIs(false));
  assert.deepEqual(
    (await runKinds()).map(({ kind }) => kind),
    ['worker.upgrade', 'worker.upgrade-cancelled'],
  );
  assert.match(workerLog(), /^\d\d:\d\d:\d\d worker\.upgrade-cancelled\n/m);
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
  assert.deepEqual(
    (await runKinds()).map(({ kind }) => kind),
    ['worker.upgrade'],
  );
  assert.doesNotMatch(workerLog(), /worker\.upgrade-cancelled/);
});

test('a worker that hands its watching run over to a newer worker writes worker.upgrade with resumes and then worker.hand-over to the old run log and its own log, before the newer worker writes run.start', async (t) => {
  const root = await realpath(await tempDir('/tmp'));
  const { logPath: _logPath, ...paths } = workerPaths(root);
  const runLog = join(root, 'run.jsonl');
  const fake = fakeRuns();
  let log = '';
  const started = await startWorker({
    root,
    ...paths,
    version: '2.0.0',
    runRepo: fake.runRepo,
    versionCheck: versionCheck(0),
    log: (text) => (log += text),
  });
  assert.ok(started);
  t.after(async () => {
    await started.close();
    const holder = await lockHolder(paths.lockPath);
    if (holder !== undefined && holder !== process.pid) {
      try {
        process.kill(holder, 'SIGKILL');
      } catch (error) {
        if (!hasCode(error, 'ESRCH')) {
          throw error;
        }
      }
    }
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
  assert.deepEqual(
    records.map(({ kind, to, version }) => ({ kind, to, version })),
    [
      { kind: 'worker.upgrade', to: '2.1.0', version: undefined },
      { kind: 'worker.hand-over', to: '2.1.0', version: undefined },
      { kind: 'run.start', to: undefined, version: '2.1.0' },
    ],
  );
  assert.equal(records[0]!.resumes, true);
  assert.match(
    log,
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
  assert.deepEqual(errors, [
    { type: 'error', root: '/repo', message: 'the run is stopping', id: 'watch-1' },
    { type: 'error', root: '/repo', message: 'the run is stopping', id: 'hunt-1' },
  ]);
  const controls = fake.controls();
  assert.equal(controls.watching?.on(), false);
  assert.equal(controls.hunting?.on(), false);
  assert.equal(controls.interrupts.afterIssue(), true);
});

test('a person who starts a run they stopped after the issue gets an error with the id of the start and the run ends as stopped', async (t) => {
  const { fake, client } = await startedRun(t);
  client.send({ type: 'stop', root: '/repo' });
  await client.next(stopping);
  client.send({ type: 'start', root: '/repo', id: 'start-1' });
  assert.deepEqual(await client.next((value) => value.type === 'error'), {
    type: 'error',
    root: '/repo',
    message: 'the run is stopping',
    id: 'start-1',
  });
  assert.equal(fake.controls().interrupts.afterIssue(), true);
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
  assert.deepEqual(await client.next((value) => value.type === 'error'), AFTER_ERROR);
  assert.equal(fake.calls.length, 1);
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
  assert.deepEqual(await client.next((value) => value.type === 'error'), {
    type: 'error',
    root: '/repo',
    message: 'the worker is restarting, try again soon',
    id: 'resume-1',
  });
  assert.equal(fake.calls.length, 1);
});

test('a worker that meets an older or equal client keeps running', async (t) => {
  const fake = fakeRuns();
  const { socketPath } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'hello', version: '1.9.9' });
  client.send({ type: 'hello', version: '2.0.0' });
  client.send({ type: 'start', root: '/repo' });
  await client.next((value) => value.type === 'runs' && value.runs['/repo'] !== undefined);
  assert.equal(fake.calls.length, 1);
});

test('a worker closes and removes its socket and lock once the last client leaves and no run is going', async (t) => {
  const { socketPath, dir, worker: started } = await worker(t, fakeRuns());
  const first = await connect(t, socketPath);
  const second = await connect(t, socketPath);
  await first.next(runsOf);
  await second.next(runsOf);
  await first.close();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual((await readdir(dir)).sort(), ['w.lock', 'w.sock']);
  await second.close();
  await started.closed;
  assert.deepEqual(await readdir(dir), []);
});

test('a worker whose last client leaves during a run keeps the run going and closes when it ends', async (t) => {
  const fake = fakeRuns();
  const { socketPath, dir, worker: started } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo' });
  await client.next((value) => value.type === 'runs' && value.runs['/repo'] !== undefined);
  await client.close();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual((await readdir(dir)).sort(), ['w.lock', 'w.sock']);
  fake.finish();
  await started.closed;
  assert.deepEqual(await readdir(dir), []);
});

test('a worker whose run ends while a client is connected sends the client the end, then closes and removes its socket and lock', async (t) => {
  const fake = fakeRuns();
  const { socketPath, dir, worker: started } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo' });
  await client.next((value) => value.type === 'runs' && value.runs['/repo'] !== undefined);
  fake.finish();
  assert.equal((await client.next((value) => value.type === 'end')).type, 'end');
  await started.closed;
  await client.closed;
  assert.deepEqual(await readdir(dir), []);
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
    t.after(() => slow.terminate());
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
    assert.deepEqual(answer, {
      type: 'error',
      root: '/repo',
      message: 'the worker is shutting down, try again soon',
      id: 'late',
    });
    assert.equal(fake.calls.length, 1);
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
  assert.equal(other.calls.length, 1);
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
  t.after(() => child.kill('SIGKILL'));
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
  assert.ok(first.length <= 5 * 1024 * 1024 + 200, `worker.log holds ${first.length} bytes`);
  assert.match(first, /^old x+\n/);
  await writeFile(`${logPath}.next`, `${first}${`new ${line}`.repeat(110_000)}`);
  await rename(`${logPath}.next`, logPath);
  const second = await trimmed('new ', `new ${line}`);
  assert.ok(second.length <= 5 * 1024 * 1024);
  assert.match(second, /^new x+\n/);
  assert.ok(second.endsWith(`new ${line}`));
});

test('a second worker that starts while another holds the lock only appends its own lines to an oversized worker.log', async (t) => {
  const root = await tempDir();
  const { lockPath, logPath } = workerPaths(root);
  await mkdir(dirname(logPath), { recursive: true });
  assert.ok(await lock(lockPath, 0));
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
  t.after(() => child.kill('SIGKILL'));
  const code = await new Promise((resolve) => child.on('exit', resolve));
  assert.equal(code, 1);
  const text = await readFile(logPath, 'utf8');
  assert.ok(text === `${old}another worker is running\n`, `worker.log holds ${text.length} bytes`);
});

test('a client of a run whose log cannot be written still sees its progress and the worker keeps answering', async (t) => {
  t.mock.method(process.stderr, 'write', () => true);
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
    assert.equal(fake.controls().print !== undefined, sent);
    await fake.controls().print?.(pass);
    if (sent) {
      assert.deepEqual(await client.next((value) => value.type === 'pass'), {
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
    assert.deepEqual(await client.next((value) => value.type === 'stopping'), {
      type: 'stopping',
      root: '/repo',
      waiting: true,
      hunting,
      id: 'stop-1',
    });
    assert.equal(await slept, false);
    fake.finish();
  }
});

test('a client that stops a run working on issues is told it does not wait, and whether a hunt is going', async (t) => {
  for (const hunting of [false, true]) {
    const { fake, client } = await startedRun(t);
    fake.controls().onHunter?.(() => hunting);
    client.send({ type: 'stop', root: '/repo', after: 'round' });
    assert.deepEqual(await client.next((value) => value.type === 'stopping'), {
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
  await assert.rejects(
    starter.next((value) => value.type === 'error'),
    /the connection closed/,
  );
  await started.closed;
});

async function stalledWorker(
  t: TestContext,
  limits: { endSendMs?: number; maxBufferedBytes?: number },
) {
  t.mock.method(process.stderr, 'write', () => true);
  const fake = fakeRuns();
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  const started = await startWorker({
    root: '/repo',
    socketPath,
    lockPath: join(dir, 'w.lock'),
    version: '2.0.0',
    runRepo: fake.runRepo,
    ...limits,
  });
  assert.ok(started);
  t.after(() => started.close());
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
  assert.ok(Date.now() - ended < 2_000);
  assert.deepEqual(await readdir(dir), []);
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
  await assert.rejects(
    stalled.next((value) => value.type === 'output' && value.text === 'last line\n'),
    /the connection closed/,
  );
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
  assert.deepEqual(await slow.next((value) => value.type === 'end'), {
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
  const started = await startWorker({
    root: '/repo',
    socketPath,
    lockPath,
    version: '2.0.0',
    runRepo: fake.runRepo,
    versionCheck: versionCheck(0),
    idleMs: 60_000,
    ...options,
  });
  assert.ok(started);
  t.after(() => started.close());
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
    assert.equal(
      await closedSoon(started.closed),
      true,
      `the worker stayed up after ${what} was removed`,
    );
    assert.equal(existsSync(lockPath), false);
  });
}

test('a worker whose socket directory gets unrelated changes keeps running and answering clients', async (t) => {
  const { socketPath, dir, started } = await socketWorker(t);
  const client = await connect(t, socketPath);
  await client.next(runsOf);
  await writeFile(join(dir, 'other.txt'), 'other\n');
  await mkdir(join(dir, 'subdir'));
  await sleep(200);
  assert.equal(await closedSoon(started.closed, 100), false);
  assert.deepEqual(await http(socketPath, 'GET'), { status: 426, body: 'Upgrade Required' });
  const another = await connect(t, socketPath);
  await another.next((value) => value.type === 'hello');
});

test('a worker whose socket notifications are unavailable detects a missing socket at its next check', async (t) => {
  t.mock.method(fs, 'watch', () => {
    throw new Error('watching is unavailable');
  });
  const { socketPath, lockPath, started } = await socketWorker(t, { socketCheckMs: 100 });
  const client = await connect(t, socketPath);
  await client.next(runsOf);
  await rm(socketPath);
  assert.equal(await closedSoon(started.closed), true);
  assert.equal(existsSync(lockPath), false);
});

async function replaceWorkerSocket(
  t: TestContext,
  oldOptions: Partial<Parameters<typeof startWorker>[0]>,
) {
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  const lockPath = join(dir, 'w.lock');
  const oldFake = fakeRuns();
  const old = await startWorker({
    root: '/repo',
    socketPath,
    lockPath,
    version: '2.0.0',
    runRepo: oldFake.runRepo,
    versionCheck: versionCheck(0),
    idleMs: 60_000,
    ...oldOptions,
  });
  assert.ok(old);
  t.after(() => old.close());
  const oldClient = await connect(t, socketPath);
  await oldClient.next(runsOf);
  await rename(lockPath, join(dir, 'old.lock'));
  const freshFake = fakeRuns();
  const fresh = await startWorker({
    root: '/repo',
    socketPath,
    lockPath,
    version: '2.0.0',
    runRepo: freshFake.runRepo,
    versionCheck: versionCheck(0),
    idleMs: 60_000,
    ...oldOptions,
  });
  assert.ok(fresh);
  t.after(() => fresh.close());
  const socketId = (await stat(socketPath)).ino;
  const lockText = await readFile(lockPath, 'utf8');
  assert.equal(await closedSoon(old.closed), true);
  assert.equal((await stat(socketPath)).ino, socketId);
  assert.equal(await readFile(lockPath, 'utf8'), lockText);
  const freshClient = await connect(t, socketPath);
  assert.deepEqual(await freshClient.next((value) => value.type === 'hello'), {
    type: 'hello',
    version: '2.0.0',
  });
  assert.equal(await closedSoon(fresh.closed, 100), false);
}

test('a worker whose socket is replaced stops on the notification and leaves the replacement socket and lock usable', async (t) => {
  await replaceWorkerSocket(t, { socketCheckMs: 60_000 });
});

test('a worker whose socket notifications are unavailable detects a replaced socket at its next check without removing the replacement', async (t) => {
  t.mock.method(fs, 'watch', () => {
    throw new Error('watching is unavailable');
  });
  await replaceWorkerSocket(t, { socketCheckMs: 100 });
});

test('a worker whose socket disappears stops claiming, ends its agent, disconnects from the daemon and exits', async (t) => {
  const home = await tempDir();
  const previousHome = process.env['HOME'];
  process.env['HOME'] = home;
  t.after(() => {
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
  t.after(async () => {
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
  t.after(() => killChildren());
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
  assert.equal(await closedSoon(started.closed, 3_000), true);
  assert.equal(stopped, true);
  assert.equal(runControls!.interrupts.afterIssue(), true);
  assert.notEqual((await command!).code, 0);
  assert.match(log, /^\d\d:\d\d:\d\d worker\.exit reason=socket-lost code=0\n$/m);
  await Promise.race([
    daemonDisconnected,
    sleep(2_000).then(() => {
      throw new Error('the worker did not disconnect from the daemon');
    }),
  ]);
});
