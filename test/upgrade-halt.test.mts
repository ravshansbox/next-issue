import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { expect, type TestContext, test, vi } from 'vitest';
import { must } from '../src/shared/exec.mts';
import type { WorkerMessage } from '../src/shared/protocol.mts';
import { workerPaths } from '../src/shared/worker-paths.mts';
import { PORTS } from '../src/worker/ports.mts';
import { runRepo } from '../src/worker/run.mts';
import { startWorker } from '../src/worker/serve.mts';
import { installGh } from './fake-gh.mts';
import { type Harness, harness, ISSUE, type Plan } from './harness.mts';
import { serveBase, writeConfig } from './helpers.mts';
import { tempDir } from './temp-dir.mts';
import { connect, fakeRegistry, versionCheck } from './worker-harness.mts';
import { stopWorker } from './worker-process.mts';

const SUCCESSOR = new URL('successor-worker.mts', import.meta.url).pathname;

const queue = [1, 2, 3].map((number) => ({
  ...ISSUE,
  number,
  createdAt: `2026-01-0${number}T00:00:00Z`,
}));

function gate() {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

async function upgradingRepo(t: TestContext, plan: Plan) {
  const root = await realpath(await tempDir('/tmp'));
  await must('git', ['init', '-q'], { cwd: root });
  await must('git', ['remote', 'add', 'origin', 'git@github.com:acme/tool.git'], { cwd: root });
  await serveBase(root);
  await writeConfig(root, { concurrency: 1 });
  await installGh(
    t,
    await tempDir(),
    `#!/bin/sh
case "$1 $2" in
  "repo view") echo '{"defaultBranchRef":{"name":"main"}}' ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`,
  );
  const target = await harness(t, { root, open: queue, ...plan });
  const original = { ...PORTS };
  Object.assign(PORTS, target.context.ports);
  t.onTestFinished(() => {
    Object.assign(PORTS, original);
  });
  const registry = await fakeRegistry(t, { version: '2.0.0' });
  const { logPath: _logPath, ...paths } = workerPaths(root);
  let log = '';
  const start = async (version: string) => {
    const worker = (await startWorker({
      root,
      ...paths,
      version,
      runRepo,
      registry: registry.url,
      versionCheck: versionCheck(0),
      log: (text) => (log += text),
    }))!;
    expect(worker).toBeTruthy();
    t.onTestFinished(async () => {
      await worker.close();
      await stopWorker(root);
    });
    return worker;
  };
  return { root, target, start, socketPath: paths.socketPath, workerLog: () => log };
}

const runOf = (root: string, value: WorkerMessage) =>
  value.type === 'runs' ? value.runs[root] : undefined;

async function upgradeDuring(
  t: TestContext,
  repo: Awaited<ReturnType<typeof upgradingRepo>>,
  reached: Promise<void>,
  release: () => void,
) {
  const worker = await repo.start('2.0.0');
  const client = await connect(t, repo.socketPath);
  client.send({ type: 'start', root: repo.root, args: ['--watch', 'on'] });
  await reached;
  client.send({
    type: 'hello',
    version: '2.1.0',
    launch: { command: process.execPath, args: [SUCCESSOR] },
  });
  await client.next((value) => runOf(repo.root, value)?.upgrade !== undefined);
  await client.close();
  release();
  await worker.closed;
}

function holdChecks(target: Harness) {
  const reached = gate();
  const released = gate();
  const waitForCiChecks = PORTS.waitForCiChecks;
  let held = false;
  vi.spyOn(PORTS, 'waitForCiChecks').mockImplementation(async (...args) => {
    if (!held) {
      held = true;
      reached.open();
      await released.opened;
    }
    return waitForCiChecks(...args);
  });
  return { target, reached: reached.opened, release: released.open };
}

async function newRunClaims(t: TestContext, repo: Awaited<ReturnType<typeof upgradingRepo>>) {
  const claimed = repo.target.machines.length;
  await repo.start('2.1.0');
  const client = await connect(t, repo.socketPath);
  client.send({ type: 'start', root: repo.root, args: ['--watch', 'off'] });
  await client.next((value) => value.type === 'end');
  expect(repo.target.machines.length).toBeGreaterThan(claimed);
}

test('a person whose run has an upgrade pending when the base checks fail for an unrelated reason sees the successor resume the run', async (t) => {
  const repo = await upgradingRepo(t, {
    baseChecks: ['fail'],
    fixerText: 'unrelated: the spec fails on main too',
  });
  const checks = holdChecks(repo.target);
  await upgradeDuring(t, repo, checks.reached, checks.release);
  expect(repo.workerLog()).toMatch(/ worker\.hand-over /);
  const client = await connect(t, repo.socketPath);
  expect(await client.next((value) => value.type === 'hello')).toStrictEqual({
    type: 'hello',
    version: '2.1.0',
  });
  const resumed = runOf(repo.root, await client.next((value) => value.type === 'runs'));
  expect(resumed?.status).toBe('running');
  client.send({ type: 'stop', root: repo.root });
  await client.next((value) => runOf(repo.root, value)?.status === 'stopped');
});

for (const [handOver, failingComments] of [
  ['', 0],
  [' and its hand-over fails at first', 1],
] as const) {
  test(`a person whose run has an upgrade pending when setup fails for a second issue in a row${handOver} sees the run end with no successor, and a later start runs again`, async (t) => {
    const repo = await upgradingRepo(t, {});
    const reached = gate();
    const released = gate();
    const runSetup = PORTS.runSetup;
    let setups = 0;
    vi.spyOn(PORTS, 'runSetup').mockImplementation(async (...args) => {
      const result = await runSetup(...args);
      setups += 1;
      if (setups === 2) {
        reached.open();
        await released.opened;
      }
      return setups <= 2 ? { ...result, code: 1 } : result;
    });
    const commentOnIssue = PORTS.commentOnIssue;
    let failures = failingComments;
    vi.spyOn(PORTS, 'commentOnIssue').mockImplementation(async (...args) => {
      if (args[1] === 2 && failures > 0) {
        failures -= 1;
        throw new Error('could not post the comment');
      }
      return commentOnIssue(...args);
    });
    await upgradeDuring(t, repo, reached.opened, released.open);
    expect(failures).toBe(0);
    expect(repo.workerLog()).not.toMatch(/ worker\.hand-over /);
    expect(existsSync(repo.socketPath)).toBe(false);
    expect(repo.target.machines).toStrictEqual([1, 2]);
    await newRunClaims(t, repo);
  });
}

test('a person whose run has an upgrade pending when the current issue ends without a halt sees the successor resume the run with its settings', async (t) => {
  const repo = await upgradingRepo(t, {});
  const checks = holdChecks(repo.target);
  await upgradeDuring(t, repo, checks.reached, checks.release);
  expect(repo.target.closed).toContain(1);
  const client = await connect(t, repo.socketPath);
  expect(await client.next((value) => value.type === 'hello')).toStrictEqual({
    type: 'hello',
    version: '2.1.0',
  });
  const resumed = runOf(repo.root, await client.next((value) => value.type === 'runs'));
  expect(resumed?.status).toBe('running');
  expect(resumed?.watching).toBe(true);
  expect(resumed?.hunting).toBe(false);
  client.send({ type: 'stop', root: repo.root });
  await client.next((value) => runOf(repo.root, value)?.status === 'stopped');
});
