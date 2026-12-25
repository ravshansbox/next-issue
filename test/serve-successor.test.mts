import fs, { existsSync } from 'node:fs';
import { appendFile, realpath, stat } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { expect, vi, type TestContext, test } from 'vitest';
import { setTimeout as delay } from 'node:timers/promises';
import type { Clock } from '../src/shared/durations.mts';
import { lockHolder } from '../src/shared/lock.mts';
import type { WorkerMessage } from '../src/shared/protocol.mts';
import { startWorker } from '../src/worker/serve.mts';
import { workerPaths } from '../src/shared/worker-paths.mts';
import { LOG_LIMIT_BYTES, trimLog } from '../src/worker/worker-log.mts';
import { watchIssues } from '../src/worker/watch.mts';
import { tempDir } from './temp-dir.mts';
import { connect, fakeRegistry, fakeRuns, versionCheck, worker } from './worker-harness.mts';
import { stopWorker } from './worker-process.mts';

const SUCCESSOR = new URL('successor-worker.mts', import.meta.url).pathname;
const REFUSING_SUCCESSOR = new URL('refusing-successor.mts', import.meta.url).pathname;

async function oldWorker(
  t: TestContext,
  options: Pick<
    Parameters<typeof startWorker>[0],
    'registry' | 'successorLaunch' | 'successorClock' | 'log' | 'versionCheck'
  > = {},
) {
  const root = await realpath(await tempDir('/tmp'));
  const { logPath: _logPath, ...paths } = workerPaths(root);
  const fake = fakeRuns();
  const started = (await startWorker({
    root,
    ...paths,
    version: '2.0.0',
    runRepo: (root, args, controls) => fake.runRepo(root, args, controls),
    versionCheck: versionCheck(0),
    ...options,
  }))!;
  expect(started).toBeTruthy();
  t.onTestFinished(async () => {
    await started.close();
    await stopWorker(root);
  });
  return { root, fake, started, socketPath: paths.socketPath };
}

const runOf = (root: string, value: WorkerMessage) =>
  value.type === 'runs' ? value.runs[root] : undefined;

function clockAtSpeed(speed: number): Clock {
  const started = Date.now();
  return {
    now: () => (Date.now() - started) * speed,
    sleep: (ms) => delay(ms / speed),
  };
}

test('a watching run that stops for a newer client comes back on the newer worker with its watching and hunting settings, after the client that said hello has gone', async (t) => {
  const { root, fake, started, socketPath } = await oldWorker(t);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root, args: ['--hunt', 'on'] });
  await client.next((value) => runOf(root, value)?.hunting === true);
  client.send({
    type: 'hello',
    version: '2.1.0',
    launch: { command: process.execPath, args: [SUCCESSOR] },
  });
  const asked = await client.next((value) => runOf(root, value)?.upgrade !== undefined);
  expect(runOf(root, asked)?.upgrade).toStrictEqual({ from: '2.0.0', to: '2.1.0', resumes: true });
  await client.close();
  fake.finish();
  await started.closed;
  const fresh = await connect(t, socketPath);
  expect(await fresh.next((value) => value.type === 'hello')).toStrictEqual({
    type: 'hello',
    version: '2.1.0',
  });
  const resumed = runOf(root, await fresh.next((value) => value.type === 'runs'));
  expect(resumed?.status).toBe('running');
  expect(resumed?.watching).toBe(true);
  expect(resumed?.hunting).toBe(true);
  fresh.send({ type: 'stop', root });
  await fresh.next((value) => runOf(root, value)?.status === 'stopped');
});

test('a person who connects to the newer worker after a hand-over still reaches it when the successor socket reuses the old socket file id', async (t) => {
  const { root, fake, started, socketPath } = await oldWorker(t);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root, args: ['--watch', 'on'] });
  await client.next((value) => runOf(root, value)?.watching === true);
  const oldSocket = fs.statSync(socketPath);
  const realStatSync = fs.statSync;
  vi.spyOn(fs, 'statSync').mockImplementation(((
    path: fs.PathLike,
    options?: fs.StatSyncOptions,
  ) => {
    const actual = (
      realStatSync as (path: fs.PathLike, options?: fs.StatSyncOptions) => fs.Stats | undefined
    )(path, options);
    return path === socketPath && actual !== undefined ? oldSocket : actual;
  }) as typeof fs.statSync as never);
  syncBuiltinESMExports();
  t.onTestFinished(() => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  });
  client.send({
    type: 'hello',
    version: '2.1.0',
    launch: { command: process.execPath, args: [SUCCESSOR] },
  });
  await client.next((value) => runOf(root, value)?.upgrade !== undefined);
  await client.close();
  fake.finish();
  await started.closed;
  const fresh = await connect(t, socketPath);
  expect(await fresh.next((value) => value.type === 'hello')).toStrictEqual({
    type: 'hello',
    version: '2.1.0',
  });
  const resumed = runOf(root, await fresh.next((value) => value.type === 'runs'));
  expect(resumed?.status).toBe('running');
  fresh.send({ type: 'stop', root });
  await fresh.next((value) => runOf(root, value)?.status === 'stopped');
});

test('a run whose upgrade a still newer client raises comes back on the newer client worker', async (t) => {
  const { root, fake, started, socketPath } = await oldWorker(t);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root, args: ['--watch', 'on'] });
  await client.next((value) => runOf(root, value)?.watching === true);
  client.send({
    type: 'hello',
    version: '2.1.0',
    launch: { command: process.execPath, args: [SUCCESSOR, '2.1.0', '0', '0'] },
  });
  await client.next((value) => runOf(root, value)?.upgrade?.to === '2.1.0');
  client.send({
    type: 'hello',
    version: '2.2.0',
    launch: { command: process.execPath, args: [SUCCESSOR, '2.2.0', '0', '0'] },
  });
  const asked = await client.next((value) => runOf(root, value)?.upgrade?.to === '2.2.0');
  expect(runOf(root, asked)?.upgrade).toStrictEqual({
    from: '2.0.0',
    to: '2.2.0',
    resumes: true,
  });
  await client.close();
  fake.finish();
  await started.closed;
  const fresh = await connect(t, socketPath);
  expect(await fresh.next((value) => value.type === 'hello')).toStrictEqual({
    type: 'hello',
    version: '2.2.0',
  });
  const resumed = runOf(root, await fresh.next((value) => value.type === 'runs'));
  expect(resumed?.status).toBe('running');
  fresh.send({ type: 'stop', root });
  await fresh.next((value) => value.type === 'end');
});

test('a worker whose npm version check finishes after a newer client connects hands its run over on the newer client worker', async (t) => {
  const registry = await fakeRegistry(t, { version: '2.1.0' });
  const marker = join(await tempDir(), 'release');
  const checked: string[] = [];
  const { root, fake, started, socketPath } = await oldWorker(t, {
    registry: registry.url,
    successorLaunch: (version) => ({
      command: process.execPath,
      args: [SUCCESSOR, version, '0', '0'],
    }),
    versionCheck: (version) => {
      checked.push(version);
      return {
        command: process.execPath,
        args: [
          '-e',
          `const fs=require('node:fs');const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(marker)})){clearInterval(t);process.exit(0)}},10)`,
        ],
      };
    },
  });
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root, args: ['--watch', 'on'] });
  await client.next((value) => runOf(root, value)?.watching === true);
  const checking = fake.controls().beforeClaim?.();
  while (checked.length === 0) {
    await delay(10);
  }
  expect(checked).toStrictEqual(['2.1.0']);
  client.send({
    type: 'hello',
    version: '2.2.0',
    launch: { command: process.execPath, args: [SUCCESSOR, '2.2.0', '0', '0'] },
  });
  await client.next((value) => runOf(root, value)?.upgrade?.to === '2.2.0');
  await appendFile(marker, '');
  await checking;
  const observer = await connect(t, socketPath);
  const observed = runOf(root, await observer.next((value) => value.type === 'runs'));
  expect(observed?.upgrade).toStrictEqual({ from: '2.0.0', to: '2.2.0', resumes: true });
  await observer.close();
  await client.close();
  fake.finish();
  await started.closed;
  const fresh = await connect(t, socketPath);
  expect(await fresh.next((value) => value.type === 'hello')).toStrictEqual({
    type: 'hello',
    version: '2.2.0',
  });
  const resumed = runOf(root, await fresh.next((value) => value.type === 'runs'));
  expect(resumed?.status).toBe('running');
  fresh.send({ type: 'stop', root });
  await fresh.next((value) => value.type === 'end');
});

test('a run whose upgrade npm raises after a newer client comes back on the npm successor', async (t) => {
  const registry = await fakeRegistry(t, { version: '2.2.0' });
  const checked: string[] = [];
  const { root, fake, started, socketPath } = await oldWorker(t, {
    registry: registry.url,
    successorLaunch: (version) => ({
      command: process.execPath,
      args: [SUCCESSOR, version, '0', '0'],
    }),
    versionCheck: versionCheck(0, checked),
  });
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root, args: ['--watch', 'on'] });
  await client.next((value) => runOf(root, value)?.watching === true);
  client.send({
    type: 'hello',
    version: '2.1.0',
    launch: { command: process.execPath, args: [SUCCESSOR, '2.1.0', '0', '0'] },
  });
  await client.next((value) => runOf(root, value)?.upgrade?.to === '2.1.0');
  await fake.controls().beforeClaim?.();
  const asked = await client.next((value) => runOf(root, value)?.upgrade?.to === '2.2.0');
  expect(runOf(root, asked)?.upgrade).toStrictEqual({
    from: '2.0.0',
    to: '2.2.0',
    resumes: true,
  });
  expect(checked).toStrictEqual(['2.2.0']);
  await client.close();
  fake.finish();
  await started.closed;
  const fresh = await connect(t, socketPath);
  expect(await fresh.next((value) => value.type === 'hello')).toStrictEqual({
    type: 'hello',
    version: '2.2.0',
  });
  const resumed = runOf(root, await fresh.next((value) => value.type === 'runs'));
  expect(resumed?.status).toBe('running');
  fresh.send({ type: 'stop', root });
  await fresh.next((value) => value.type === 'end');
});

test('a person who switches the hunt severity of a running run to low sees the run stop for a newer client and come back on the newer worker hunting at low', async (t) => {
  const { root, fake, started, socketPath } = await oldWorker(t);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root, args: ['--hunt', 'on', '--hunt-severity', 'high'] });
  await client.next((value) => runOf(root, value)?.huntSeverity === 'high');
  client.send({ type: 'hunt', root, on: true, severity: 'low' });
  await client.next((value) => runOf(root, value)?.huntSeverity === 'low');
  client.send({
    type: 'hello',
    version: '2.1.0',
    launch: { command: process.execPath, args: [SUCCESSOR] },
  });
  await client.next((value) => runOf(root, value)?.upgrade !== undefined);
  await client.close();
  fake.finish();
  await started.closed;
  const fresh = await connect(t, socketPath);
  const resumed = runOf(
    root,
    await fresh.next((value) => runOf(root, value)?.status === 'running'),
  );
  expect(resumed?.hunting).toBe(true);
  expect(resumed?.huntSeverity).toBe('low');
  fresh.send({ type: 'stop', root });
  await fresh.next((value) => runOf(root, value)?.status === 'stopped');
});

test('a person whose run read a new CLI and hunt severity from the config sees it come back on a newer worker without either given, so the newer worker reads them from the config', async (t) => {
  const { root, fake, started, socketPath } = await oldWorker(t);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root, args: ['--watch', 'on'] });
  await client.next((value) => runOf(root, value)?.watching === true);
  fake.controls().onEvent!({
    kind: 'run.start',
    log: join(root, 'run.jsonl'),
    runId: 'run-1',
    cli: 'pi',
    huntSeverity: 'low',
  });
  fake.controls().onEvent!({ kind: 'config.reload', cli: 'claude', huntSeverity: 'high' });
  const reread = await client.next((value) => runOf(root, value)?.cli === 'claude');
  expect(runOf(root, reread)?.huntSeverity).toBe('high');
  client.send({
    type: 'hello',
    version: '2.1.0',
    launch: { command: process.execPath, args: [SUCCESSOR] },
  });
  await client.next((value) => runOf(root, value)?.upgrade !== undefined);
  await client.close();
  fake.finish();
  await started.closed;
  const fresh = await connect(t, socketPath);
  const resumed = runOf(
    root,
    await fresh.next((value) => runOf(root, value)?.status === 'running'),
  );
  expect(resumed?.cli).toBe(undefined);
  expect(resumed?.huntSeverity).toBe(undefined);
  fresh.send({ type: 'stop', root });
  await fresh.next((value) => runOf(root, value)?.status === 'stopped');
});

test('a person who switches a run on pi to claude while an issue runs sees the run stop for a newer client and come back on the newer worker with the CLI claude', async (t) => {
  const { root, fake, started, socketPath } = await oldWorker(t);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root, args: ['--watch', 'on', '--cli', 'pi'] });
  await client.next((value) => runOf(root, value)?.watching === true);
  fake.controls().onEvent!({ kind: 'issue.start', issue: 7 });
  client.send({ type: 'start', root, args: ['--cli', 'claude'] });
  const switched = await client.next((value) => runOf(root, value)?.nextCli === 'claude');
  expect(runOf(root, switched)?.cli).toBe('pi');
  client.send({
    type: 'hello',
    version: '2.1.0',
    launch: { command: process.execPath, args: [SUCCESSOR] },
  });
  await client.next((value) => runOf(root, value)?.upgrade !== undefined);
  await client.close();
  fake.finish();
  await started.closed;
  const fresh = await connect(t, socketPath);
  const resumed = runOf(
    root,
    await fresh.next((value) => runOf(root, value)?.status === 'running'),
  );
  expect(resumed?.cli).toBe('claude');
  expect(resumed?.nextCli).toBe(undefined);
  fresh.send({ type: 'stop', root });
  await fresh.next((value) => runOf(root, value)?.status === 'stopped');
});

test('a worker that hands its watching run over to a newer worker writes worker.exit with reason hand-over and code 0', async (t) => {
  let log = '';
  const { root, fake, started, socketPath } = await oldWorker(t, { log: (text) => (log += text) });
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root, args: ['--watch', 'on'] });
  await client.next((value) => runOf(root, value)?.watching === true);
  client.send({
    type: 'hello',
    version: '2.1.0',
    launch: { command: process.execPath, args: [SUCCESSOR] },
  });
  await client.next((value) => runOf(root, value)?.upgrade !== undefined);
  await client.close();
  fake.finish();
  await started.closed;
  expect(log).toMatch(/^\d\d:\d\d:\d\d worker\.exit reason=hand-over code=0\n$/m);
  const fresh = await connect(t, socketPath);
  fresh.send({ type: 'stop', root });
  await fresh.next((value) => runOf(root, value)?.status === 'stopped');
});

test('a person whose watching run stops for a newer client sees it come back on a newer worker that starts listening only after 40 seconds on the clock of the worker', async (t) => {
  const { root, fake, started, socketPath } = await oldWorker(t, {
    successorClock: clockAtSpeed(20),
  });
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root, args: ['--watch', 'on'] });
  await client.next((value) => runOf(root, value)?.watching === true);
  client.send({
    type: 'hello',
    version: '2.1.0',
    launch: { command: process.execPath, args: [SUCCESSOR, '2.1.0', '0', '2000'] },
  });
  await client.next((value) => runOf(root, value)?.upgrade !== undefined);
  await client.close();
  fake.finish();
  await started.closed;
  const fresh = await connect(t, socketPath);
  const resumed = runOf(root, await fresh.next((value) => value.type === 'runs'));
  expect(resumed?.status).toBe('running');
  expect(resumed?.watching).toBe(true);
  fresh.send({ type: 'stop', root });
  await fresh.next((value) => runOf(root, value)?.status === 'stopped');
});

test('a person whose watching run stops for a newer client sees it come back on the newer worker after another client connected to that worker and left before the resume', async (t) => {
  let log = '';
  let visited = false;
  const { root, fake, started, socketPath } = await oldWorker(t, {
    log: (text) => (log += text),
    successorClock: {
      now: Date.now,
      sleep: async (ms) => {
        if (!visited) {
          await vi.waitFor(
            async () => {
              const visitor = await connect(t, socketPath);
              await visitor.next((value) => value.type === 'runs');
              await visitor.close();
            },
            { timeout: 30_000, interval: 50 },
          );
          visited = true;
        }
        await delay(ms);
      },
    },
  });
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root, args: ['--watch', 'on'] });
  await client.next((value) => runOf(root, value)?.watching === true);
  client.send({
    type: 'hello',
    version: '2.1.0',
    launch: { command: process.execPath, args: [SUCCESSOR] },
  });
  await client.next((value) => runOf(root, value)?.upgrade !== undefined);
  await client.close();
  fake.finish();
  expect(await started.closed).toBe(0);
  expect(visited).toBe(true);
  expect(log).toMatch(/^\d\d:\d\d:\d\d worker\.exit reason=hand-over code=0\n$/m);
  const fresh = await connect(t, socketPath);
  const resumed = runOf(root, await fresh.next((value) => value.type === 'runs'));
  expect(resumed?.status).toBe('running');
  expect(resumed?.watching).toBe(true);
  fresh.send({ type: 'stop', root });
  await fresh.next((value) => runOf(root, value)?.status === 'stopped');
});

test('a client of a watching run whose worker cannot start the newer worker sees the run fail with the reason', async (t) => {
  const { root, fake, started, socketPath } = await oldWorker(t);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root, args: ['--watch', 'on'] });
  await client.next((value) => runOf(root, value)?.watching === true);
  client.send({
    type: 'hello',
    version: '2.1.0',
    launch: { command: join(root, 'missing'), args: ['serve'] },
  });
  await client.next((value) => runOf(root, value)?.upgrade !== undefined);
  fake.finish();
  const failed = runOf(root, await client.next((value) => runOf(root, value)?.status === 'failed'));
  expect(failed?.error ?? '').toMatch(
    /^the worker could not start next-issue 2\.1\.0: the next-issue worker exited before it listened: .*ENOENT/,
  );
  await started.closed;
  await client.closed;
});

test('a worker that cannot start the newer worker writes worker.exit with reason hand-over-failed, code 1 and the error, and closes with code 1', async (t) => {
  let log = '';
  const { root, fake, started, socketPath } = await oldWorker(t, { log: (text) => (log += text) });
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root, args: ['--watch', 'on'] });
  await client.next((value) => runOf(root, value)?.watching === true);
  client.send({
    type: 'hello',
    version: '2.1.0',
    launch: { command: join(root, 'missing'), args: ['serve'] },
  });
  await client.next((value) => runOf(root, value)?.upgrade !== undefined);
  fake.finish();
  expect(await started.closed).toBe(1);
  expect(log).toMatch(
    /^\d\d:\d\d:\d\d worker\.exit reason=hand-over-failed code=1 error=the worker could not start next-issue 2\.1\.0: .*\n$/m,
  );
  await client.closed;
});

test('a worker that hands its watching run over to a newer worker that refuses the resume writes the refusal in worker.exit and shows it on the failed run', async (t) => {
  let log = '';
  const { root, fake, started, socketPath } = await oldWorker(t, {
    log: (text) => (log += text),
    successorClock: clockAtSpeed(0.4),
  });
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root, args: ['--watch', 'on'] });
  await client.next((value) => runOf(root, value)?.watching === true);
  client.send({
    type: 'hello',
    version: '2.1.0',
    launch: { command: process.execPath, args: [REFUSING_SUCCESSOR] },
  });
  await client.next((value) => runOf(root, value)?.upgrade !== undefined);
  fake.finish();
  const failed = runOf(root, await client.next((value) => runOf(root, value)?.status === 'failed'));
  expect(failed?.error).toBe(
    'the worker could not start next-issue 2.1.0: the worker is shutting down, try again soon',
  );
  expect(await started.closed).toBe(1);
  expect(log).toMatch(
    /^\d\d:\d\d:\d\d worker\.exit reason=hand-over-failed code=1 error=the worker could not start next-issue 2\.1\.0: the worker is shutting down, try again soon\n$/m,
  );
});

test('a client of a watching run that fails while it stops for a newer client sees the run fail, and no newer worker starts it again', async (t) => {
  const { root, fake, started, socketPath } = await oldWorker(t);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root, args: ['--watch', 'on'] });
  await client.next((value) => runOf(root, value)?.watching === true);
  client.send({
    type: 'hello',
    version: '2.1.0',
    launch: { command: process.execPath, args: [SUCCESSOR] },
  });
  await client.next((value) => runOf(root, value)?.upgrade !== undefined);
  fake.controls().onEvent!({
    kind: 'issues.fail',
    error: 'gh failed',
    ts: '2026-11-02T10:00:00.000Z',
  });
  fake.finish(1);
  const ended = runOf(
    root,
    await client.next((value) => runOf(root, value)?.status !== 'stopping'),
  );
  expect(ended?.status).toBe('failed');
  expect(ended?.error).toBe('gh failed');
  await started.closed;
  await client.closed;
  expect(await lockHolder(workerPaths(root).lockPath)).toBe(undefined);
});

test('a client that says hello with a malformed way to start the worker gets an error that names it', async (t) => {
  const { socketPath } = await worker(t, fakeRuns());
  const client = await connect(t, socketPath);
  for (const launch of [{ command: 5, args: [] }, { command: 'npx' }, 'npx']) {
    client.send({ type: 'hello', version: '2.1.0', launch } as never);
    expect(await client.next((value) => value.type === 'error')).toStrictEqual({
      type: 'error',
      root: '/repo',
      message: 'a hello message needs its launch as a command and a list of args',
    });
  }
});

test('a run with watching off that stops because npm serves a newer next-issue that npx can run comes back on the newer worker with watching and hunting off', async (t) => {
  const registry = await fakeRegistry(t, { version: '2.1.0' });
  const checked: string[] = [];
  const { root, fake, started, socketPath } = await oldWorker(t, {
    registry: registry.url,
    successorLaunch: (version) => ({ command: process.execPath, args: [SUCCESSOR, version] }),
    versionCheck: versionCheck(0, checked),
  });
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root, args: ['--watch', 'off'] });
  await client.next((value) => runOf(root, value)?.status === 'running');
  await fake.controls().beforeClaim?.();
  expect(fake.controls().interrupts.afterIssue()).toBe(true);
  expect(checked).toStrictEqual(['2.1.0']);
  fake.finish();
  await started.closed;
  const fresh = await connect(t, socketPath);
  expect(await fresh.next((value) => value.type === 'hello')).toStrictEqual({
    type: 'hello',
    version: '2.1.0',
  });
  const resumed = runOf(root, await fresh.next((value) => value.type === 'runs'));
  expect(resumed?.watching).toBe(false);
  expect(resumed?.hunting).toBe(false);
  fresh.send({ type: 'stop', root });
  await fresh.next((value) => value.type === 'end');
});

test('a run that is about to claim an issue and hunt at the same time shares one registry read and one npx check, and a later check runs again', async (t) => {
  vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
  const registry = await fakeRegistry(t, { version: '2.1.0' });
  const checked: string[] = [];
  const { root, fake, started, socketPath } = await oldWorker(t, {
    registry: registry.url,
    successorLaunch: (version) => ({ command: process.execPath, args: [SUCCESSOR, version] }),
    versionCheck: versionCheck(1, checked),
  });
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root, args: ['--watch', 'on'] });
  await client.next((value) => runOf(root, value)?.status === 'running');
  await Promise.all([fake.controls().beforeClaim?.(), fake.controls().beforeHunt?.()]);
  expect(registry.asked()).toBe(1);
  expect(checked).toStrictEqual(['2.1.0']);
  await fake.controls().beforeClaim?.();
  expect(registry.asked()).toBe(2);
  expect(checked).toStrictEqual(['2.1.0', '2.1.0']);
  await client.close();
  fake.finish();
  await started.closed;
});

test('a run that is about to claim an issue while npm serves a newer next-issue that npx cannot run yet goes on without an upgrade, the worker says it stays on its version and checks again before the issue after', async (t) => {
  let log = '';
  const written: string[] = [];
  vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
    written.push(String(chunk));
    return true;
  }) as never);
  const registry = await fakeRegistry(t, { version: '2.1.0' });
  const checked: string[] = [];
  const { root, fake, started, socketPath } = await oldWorker(t, {
    registry: registry.url,
    successorLaunch: (version) => ({ command: process.execPath, args: [SUCCESSOR, version] }),
    versionCheck: versionCheck(1, checked),
    log: (text) => (log += text),
  });
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root, args: ['--watch', 'on'] });
  await client.next((value) => runOf(root, value)?.status === 'running');
  await fake.controls().beforeClaim?.();
  expect(fake.controls().interrupts.afterIssue()).toBe(false);
  await fake.controls().beforeClaim?.();
  expect(fake.controls().interrupts.afterIssue()).toBe(false);
  expect(checked).toStrictEqual(['2.1.0', '2.1.0']);
  const stays = written.filter((line) => line.startsWith('the worker stays on next-issue '));
  expect(stays.length).toBe(2);
  for (const line of stays) {
    expect(line).toMatch(/^the worker stays on next-issue 2\.0\.0: .+\n$/);
  }
  await client.close();
  fake.finish();
  await started.closed;
  expect(log).toMatch(/^\d\d:\d\d:\d\d worker\.exit reason=idle code=0\n$/m);
});

test('a worker that starts a newer worker leaves worker.log whole, so it keeps the lines the newer worker appends meanwhile', async (t) => {
  const { root, fake, started, socketPath } = await oldWorker(t);
  const { logPath } = workerPaths(root);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root, args: ['--watch', 'on'] });
  await client.next((value) => runOf(root, value)?.watching === true);
  client.send({
    type: 'hello',
    version: '2.1.0',
    launch: { command: process.execPath, args: [SUCCESSOR, '2.1.0', '0', '500'] },
  });
  await client.next((value) => runOf(root, value)?.upgrade !== undefined);
  await client.close();
  fake.finish();
  while (existsSync(socketPath)) {
    await delay(5);
  }
  const line = `${'x'.repeat(99)}\n`;
  await appendFile(logPath, line.repeat(LOG_LIMIT_BYTES / line.length + 10));
  const before = (await stat(logPath)).size;
  let handedOver = false;
  void started.closed.then(() => (handedOver = true));
  while (!handedOver) {
    trimLog(logPath);
    await delay(10);
  }
  expect(
    (await stat(logPath)).size >= before,
    'worker.log was cut during the hand-over',
  ).toBeTruthy();
  const fresh = await connect(t, socketPath);
  fresh.send({ type: 'stop', root });
  await fresh.next((value) => runOf(root, value)?.status === 'stopped');
});

function huntingRun(fake: ReturnType<typeof fakeRuns>): {
  hunts: () => number;
  hunted: Promise<void>;
} {
  let hunts = 0;
  let hunted: () => void = () => undefined;
  const firstHunt = new Promise<void>((resolve) => {
    hunted = resolve;
  });
  const runRepo = fake.runRepo;
  fake.runRepo = (root, args, controls) => {
    void runRepo(root, args, controls);
    return watchIssues({
      issues: async () => [],
      process: async () => {
        throw new Error('no issue to process');
      },
      stop: controls.interrupts.afterIssue,
      wait: (minutes, woken) => controls.interrupts.sleep(minutes * 60_000, woken),
      passEnd: async () => undefined,
      unreadable: () => undefined,
      unavailable: () => undefined,
      agentCalls: () => 0,
      hunter: {
        cap: 1,
        ready: async () => [],
        hunt: async () => {
          hunts += 1;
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
      beforeHunt: controls.beforeHunt,
    }).then(() => 0);
  };
  return { hunts: () => hunts, hunted: firstHunt };
}

function watchingRun(fake: ReturnType<typeof fakeRuns>): void {
  const runRepo = fake.runRepo;
  fake.runRepo = (root, args, controls) => {
    void runRepo(root, args, controls);
    return watchIssues({
      issues: async () => [],
      process: async () => {
        throw new Error('no issue to process');
      },
      stop: controls.interrupts.afterIssue,
      wait: (minutes, woken) => controls.interrupts.sleep(minutes * 60_000, woken),
      passEnd: async () => undefined,
      unreadable: () => undefined,
      unavailable: () => undefined,
      agentCalls: () => 0,
      watching: controls.watching,
      beforePass: controls.beforePass,
    }).then(() => 0);
  };
}

test('a hunting run with no ready issues that is about to hunt while npm serves a newer next-issue starts no hunt, stops for an upgrade that resumes, and comes back on the newer worker with hunting on', async (t) => {
  const registry = await fakeRegistry(t, { version: '2.1.0' });
  const { root, fake, started, socketPath } = await oldWorker(t, {
    registry: registry.url,
    successorLaunch: (version) => ({ command: process.execPath, args: [SUCCESSOR, version] }),
  });
  const run = huntingRun(fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root, args: ['--hunt', 'on'] });
  const asked = await client.next((value) => runOf(root, value)?.upgrade !== undefined);
  expect(runOf(root, asked)?.upgrade).toStrictEqual({ from: '2.0.0', to: '2.1.0', resumes: true });
  await client.close();
  await started.closed;
  expect(run.hunts()).toBe(0);
  const fresh = await connect(t, socketPath);
  expect(await fresh.next((value) => value.type === 'hello')).toStrictEqual({
    type: 'hello',
    version: '2.1.0',
  });
  const resumed = runOf(root, await fresh.next((value) => value.type === 'runs'));
  expect(resumed?.status).toBe('running');
  expect(resumed?.hunting).toBe(true);
  fresh.send({ type: 'stop', root });
  await fresh.next((value) => runOf(root, value)?.status === 'stopped');
});

test('a watching run with no open issues and hunting off that starts a pass while npm serves a newer next-issue stops for an upgrade that resumes, and comes back on the newer worker with watching on and hunting off', async (t) => {
  const registry = await fakeRegistry(t, { version: '2.1.0' });
  const { root, fake, started, socketPath } = await oldWorker(t, {
    registry: registry.url,
    successorLaunch: (version) => ({ command: process.execPath, args: [SUCCESSOR, version] }),
  });
  watchingRun(fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root, args: ['--watch', 'on'] });
  const asked = await client.next((value) => runOf(root, value)?.upgrade !== undefined);
  expect(runOf(root, asked)?.upgrade).toStrictEqual({ from: '2.0.0', to: '2.1.0', resumes: true });
  await client.close();
  await started.closed;
  const fresh = await connect(t, socketPath);
  expect(await fresh.next((value) => value.type === 'hello')).toStrictEqual({
    type: 'hello',
    version: '2.1.0',
  });
  const resumed = runOf(root, await fresh.next((value) => value.type === 'runs'));
  expect(resumed?.status).toBe('running');
  expect(resumed?.watching).toBe(true);
  expect(resumed?.hunting).toBe(false);
  fresh.send({ type: 'stop', root });
  await fresh.next((value) => runOf(root, value)?.status === 'stopped');
});

for (const [answer, what] of [
  [{ version: '2.0.0' }, 'the same version'],
  [{ version: '1.9.0' }, 'an older version'],
  [{ status: 500 }, 'an error'],
  ['silent', 'nothing for 3 seconds'],
] as const) {
  test(`a hunting run that is about to hunt while npm answers with ${what} starts the hunt as before`, async (t) => {
    const registry = await fakeRegistry(t, answer);
    const { root, started, socketPath, fake } = await oldWorker(t, { registry: registry.url });
    const run = huntingRun(fake);
    const client = await connect(t, socketPath);
    client.send({ type: 'start', root, args: ['--hunt', 'on'] });
    await run.hunted;
    expect(run.hunts()).toBe(1);
    expect(registry.asked()).toBe(1);
    client.send({ type: 'stop', root });
    const ended = runOf(
      root,
      await client.next(
        (value) => value.type === 'runs' && runOf(root, value)?.status === 'stopped',
      ),
    );
    expect(ended?.upgrade).toBe(undefined);
    await started.close();
  });
}

test('a hunting run that is about to hunt while npm cannot be reached starts the hunt as before', async (t) => {
  const { root, started, socketPath, fake } = await oldWorker(t, {
    registry: 'http://127.0.0.1:1/next-issue/latest',
  });
  const run = huntingRun(fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root, args: ['--hunt', 'on'] });
  await run.hunted;
  expect(run.hunts()).toBe(1);
  client.send({ type: 'stop', root });
  await client.next((value) => runOf(root, value)?.status === 'stopped');
  await started.close();
});
