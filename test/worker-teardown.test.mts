import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { workerPaths } from '../src/shared/worker-paths.mts';
import { sleep } from './helpers.mts';
import { stopWorker } from './worker-process.mts';

const WORKER = fileURLToPath(new URL('./fixtures/worker-serve.mts', import.meta.url));
const SLOW = fileURLToPath(new URL('./fixtures/worker-slow.mts', import.meta.url));
const STUBBORN = fileURLToPath(new URL('./fixtures/worker-stubborn.mts', import.meta.url));
const FIXTURE_CONFIG = fileURLToPath(new URL('./fixtures/vitest.config.mts', import.meta.url));
const VITEST = fileURLToPath(new URL('../node_modules/vitest/vitest.mjs', import.meta.url));

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function newRoot(): Promise<string> {
  return mkdtemp(join('/tmp', 'ni-'));
}

async function ready(
  script: string,
  root: string,
): Promise<{
  child: ReturnType<typeof spawn>;
  pid: number;
  exited: Promise<number | null>;
}> {
  const child = spawn(process.execPath, [script], {
    env: { ...process.env, WORKER_ROOT: root },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk;
  });
  child.stderr.on('data', (chunk) => {
    output += chunk;
  });
  const deadline = Date.now() + 10_000;
  while (!output.includes('ready ') && !output.includes('worker.start') && Date.now() < deadline) {
    await sleep(25);
  }
  if (!output.includes('ready ') && !output.includes('worker.start')) {
    child.kill('SIGKILL');
    throw new Error(`the fixture did not start: ${output}`);
  }
  return { child, pid: child.pid!, exited };
}

async function killFixture(
  child: ReturnType<typeof spawn>,
  exited: Promise<number | null>,
): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL');
  }
  await exited;
}

test('a test that stops a real worker finds it gone with its socket and lock before the repository is removed', async () => {
  const root = await newRoot();
  const { child, pid, exited } = await ready(WORKER, root);
  try {
    await stopWorker(root);
    expect(alive(pid)).toBe(false);
    const { socketPath, lockPath } = workerPaths(root);
    expect(existsSync(socketPath)).toBe(false);
    expect(existsSync(lockPath)).toBe(false);
  } finally {
    await killFixture(child, exited);
    await rm(root, { recursive: true, force: true });
  }
});

test('a test that stops a worker that was killed removes its stale socket and lock files', async () => {
  const root = await newRoot();
  const { child, exited } = await ready(WORKER, root);
  try {
    await killFixture(child, exited);
    const { socketPath, lockPath } = workerPaths(root);
    expect(existsSync(lockPath)).toBe(true);
    await stopWorker(root);
    expect(existsSync(socketPath)).toBe(false);
    expect(existsSync(lockPath)).toBe(false);
  } finally {
    await killFixture(child, exited);
    await rm(root, { recursive: true, force: true });
  }
});

test('a test that stops a worker still shutting down after SIGTERM waits for it to exit', async () => {
  const root = await newRoot();
  const { child, pid, exited } = await ready(SLOW, root);
  try {
    const startedAt = Date.now();
    await stopWorker(root);
    const elapsed = Date.now() - startedAt;
    expect(alive(pid)).toBe(false);
    expect(elapsed >= 300, `stopWorker returned after ${elapsed} ms`).toBe(true);
  } finally {
    await killFixture(child, exited);
    await rm(root, { recursive: true, force: true });
  }
});

test('a test that stops a worker that ignores SIGTERM sees a failure within a bounded time', async () => {
  const root = await newRoot();
  const { child, exited } = await ready(STUBBORN, root);
  try {
    const startedAt = Date.now();
    await expect(stopWorker(root, 250)).rejects.toThrow(/stop|exit|worker|timeout/i);
    const elapsed = Date.now() - startedAt;
    expect(elapsed >= 150, `stopWorker failed after ${elapsed} ms`).toBe(true);
    expect(elapsed < 3_000, `stopWorker failed after ${elapsed} ms`).toBe(true);
  } finally {
    await killFixture(child, exited);
    await rm(root, { recursive: true, force: true });
  }
});

test('a test that stops its own worker leaves an unrelated worker running', async () => {
  const mineRoot = await newRoot();
  const otherRoot = await newRoot();
  const mine = await ready(WORKER, mineRoot);
  const other = await ready(WORKER, otherRoot);
  try {
    await stopWorker(mineRoot);
    expect(alive(mine.pid)).toBe(false);
    expect(alive(other.pid)).toBe(true);
  } finally {
    await killFixture(mine.child, mine.exited);
    await killFixture(other.child, other.exited);
    await stopWorker(otherRoot).catch(() => undefined);
    await rm(mineRoot, { recursive: true, force: true });
    await rm(otherRoot, { recursive: true, force: true });
  }
});

test('a successful test and an intentionally failing test both stop and await their worker before their repository is removed', async () => {
  for (const fail of ['0', '1']) {
    const root = await newRoot();
    const statusDir = await newRoot();
    const pidFile = join(statusDir, 'pid');
    try {
      const child = spawn(process.execPath, [VITEST, 'run', '--config', FIXTURE_CONFIG], {
        cwd: fileURLToPath(new URL('..', import.meta.url)),
        env: {
          ...process.env,
          TEARDOWN_ROOT: root,
          TEARDOWN_PID_FILE: pidFile,
          TEARDOWN_FAIL: fail,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.on('data', (chunk) => {
        output += chunk;
      });
      child.stderr.on('data', (chunk) => {
        output += chunk;
      });
      const code = await new Promise<number | null>((resolve) => child.once('exit', resolve));
      if (fail === '1') {
        expect(code, output).not.toBe(0);
      } else {
        expect(code, output).toBe(0);
      }
      const pid = Number(await readFile(pidFile, 'utf8'));
      expect(alive(pid), `the fixture worker ${pid} is still running\n${output}`).toBe(false);
      const { socketPath, lockPath } = workerPaths(root);
      expect(existsSync(socketPath)).toBe(false);
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      const pidText = await readFile(pidFile, 'utf8').catch(() => '');
      const leaked = Number(pidText);
      if (leaked > 0 && alive(leaked)) {
        process.kill(leaked, 'SIGKILL');
        for (let left = 100; left > 0 && alive(leaked); left -= 1) {
          await sleep(10);
        }
      }
      await rm(root, { recursive: true, force: true });
      await rm(statusDir, { recursive: true, force: true });
    }
  }
});
