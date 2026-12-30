import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type TestContext, test } from 'vitest';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { daemonPaths } from '../src/shared/worker-paths.mts';
import { startWorker } from '../src/worker/serve.mts';
import { pendingIssues } from '../src/worker/pending.mts';
import { harness, SAVED } from './harness.mts';
import { writeState } from '../src/shared/state.mts';
import { sleep } from './helpers.mts';
import { answerQueue, queued, queueLines } from './queue.mts';
import { tempDir } from './temp-dir.mts';
import { connect, fakeRuns, runsOf, versionCheck } from './worker-harness.mts';
import { stopDaemon } from './worker-process.mts';

const CLI = fileURLToPath(new URL('../src/cli.mts', import.meta.url));

const workersToClose: (() => Promise<void>)[] = [];

async function userHome(t: TestContext): Promise<string> {
  const home = await tempDir();
  process.env['HOME'] = home;
  t.onTestFinished(async () => {
    await Promise.all(workersToClose.splice(0).map((close) => close()));
    await stopDaemon(home);
  });
  return home;
}

async function daemonPid(home: string): Promise<number | undefined> {
  const text = await readFile(daemonPaths(home).lockPath, 'utf8').catch(() => '');
  const pid = Number(text.split(' ')[0]);
  return pid > 0 ? pid : undefined;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function reportingWorker(root: string, fake = fakeRuns()) {
  const dir = await tempDir();
  const socketPath = join(dir, 'w.sock');
  const started = (await startWorker({
    root,
    socketPath,
    lockPath: join(dir, 'w.lock'),
    version: '2.0.0',
    runRepo: fake.runRepo,
    versionCheck: versionCheck(0),
    idleMs: 60_000,
    daemonLaunch: { command: process.execPath, args: [CLI, 'daemon'] },
    daemonRetryMs: 100,
  }))!;
  expect(started).toBeTruthy();
  workersToClose.push(started.close);
  return { socketPath, worker: started, fake };
}

async function workersCommand(home: string): Promise<string> {
  const { stdout } = await promisify(execFile)(process.execPath, [CLI, 'workers'], {
    cwd: await tempDir(),
    env: { ...process.env, HOME: home },
  });
  return stdout;
}

async function listedAs(home: string, expected: string): Promise<void> {
  let last = '';
  for (let left = 200; left > 0; left -= 1) {
    last = await workersCommand(home);
    if (last === expected) {
      return;
    }
    await sleep(50);
  }
  expect(last).toBe(expected);
}

function block(root: string, lines: string[]): string {
  return [root, ...lines.map((line) => `  ${line}`)].join('\n');
}

test('a user who runs workers outside a repository with no worker running sees an empty list', async (t) => {
  const home = await userHome(t);
  expect(await workersCommand(home)).toBe('no worker is running\n');
});

async function twoRepositories(t: TestContext) {
  const home = await userHome(t);
  const [first, second] = [await tempDir(), await tempDir()].sort();
  const [busy, idle] = await Promise.all([reportingWorker(first!), reportingWorker(second!)]);
  const client = await connect(t, busy.socketPath);
  client.send({ type: 'start', root: first!, args: [] });
  await client.next((value) => value.type === 'runs' && value.runs[first!] !== undefined);
  busy.fake.controls().onEvent!({ kind: 'issue.start', issue: 7 });
  busy.fake.controls().onEvent!({ kind: 'implement.start', issue: 7 });
  await client.next(runsOf);
  const listed = `${[
    block(first!, [
      'worker: 2.0.0',
      'state: running',
      'watching: on',
      'hunting: off',
      'issues:',
      '  #7 implementing',
    ]),
    block(second!, ['worker: 2.0.0', 'state: no run']),
  ].join('\n')}\n`;
  return { home, first: first!, second: second!, busy, idle, listed };
}

test('a user who runs workers outside a repository sees the workers of two repositories with their run status and issue steps', async (t) => {
  const { home, listed } = await twoRepositories(t);
  await listedAs(home, listed);
});

test('a user who runs workers during a run with saved, pending and blocked issues sees all three lines for that run', async (t) => {
  const home = await userHome(t);
  const root = await tempDir();
  const target = await harness(t);
  await writeState(target.context.repo, { ...SAVED, issue: 5, handedOver: true });
  answerQueue(target, { pending: [queued(3), queued(5)], blocked: [queued(9)] });
  target.context.ports.openBlockers = async (_repo, issue) => (issue === 5 ? [] : ['#3']);
  await pendingIssues(target.context);
  await expect
    .poll(() => queueLines(target))
    .toStrictEqual([
      'ready to resume: #5',
      'pending: #3',
      'blocked: #9 (by #3)',
      'issues: none, looking for one',
    ]);
  const busy = await reportingWorker(root);
  const client = await connect(t, busy.socketPath);
  client.send({ type: 'start', root, args: [] });
  await client.next((value) => value.type === 'runs' && value.runs[root] !== undefined);
  for (const record of target.events) {
    busy.fake.controls().onEvent!(record);
  }
  busy.fake.controls().onEvent!({ kind: 'issue.start', issue: 7 });
  await client.next((value) => value.type === 'runs' && value.runs[root]?.issues.length === 1);
  await listedAs(
    home,
    `${block(root, [
      'worker: 2.0.0',
      'state: running',
      'watching: on',
      'hunting: off',
      'ready to resume: #5',
      'pending: #3',
      'blocked: #9 (by #3)',
      'issues:',
      '  #7 starting',
    ])}\n`,
  );
});

test('a user who runs workers while a run is stopping sees the state stop scheduled', async (t) => {
  const { home, first, busy, listed } = await twoRepositories(t);
  const client = await connect(t, busy.socketPath);
  client.send({ type: 'stop', root: first, after: 'issue' });
  await client.next((value) => value.type === 'runs' && value.runs[first]?.status === 'stopping');
  await listedAs(home, listed.replace('  state: running', '  state: stop scheduled'));
});

test('a user who runs workers after a worker closes no longer sees that worker', async (t) => {
  const { home, first, busy, idle, listed } = await twoRepositories(t);
  await listedAs(home, listed);
  await idle.worker.close();
  await listedAs(home, `${listed.split('\n').slice(0, 7).join('\n')}\n`);
  expect(listed.split('\n')[0]).toBe(first);
  expect(busy.fake.calls.length).toBe(1);
});

test('a user who runs workers after the daemon restarts sees both workers again with the same run', async (t) => {
  const { home, busy, listed } = await twoRepositories(t);
  await listedAs(home, listed);
  const pid = (await daemonPid(home))!;
  process.kill(pid, 'SIGTERM');
  while (alive(pid)) {
    await sleep(25);
  }
  await listedAs(home, listed);
  expect(busy.fake.calls.length).toBe(1);
});

test('a user who runs workers while a worker reports a malformed run sees only the workers with a well-formed report', async (t) => {
  const { home, listed } = await twoRepositories(t);
  await listedAs(home, listed);
  const daemon = await connect(t, daemonPaths(home).socketPath);
  daemon.send({
    type: 'report',
    root: '/',
    version: '2.0.0',
    progress: { status: 'running', issues: [null] },
  } as never);
  await sleep(100);
  await listedAs(home, listed);
});
