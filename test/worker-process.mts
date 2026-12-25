import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import { hasCode } from '../src/shared/errors.mts';
import { lockHolder } from '../src/shared/lock.mts';
import { daemonPaths, workerPaths } from '../src/shared/worker-paths.mts';
import { sleep } from './helpers.mts';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !hasCode(error, 'ESRCH');
  }
}

export async function stopWorker(root: string, timeoutMs = 5_000): Promise<void> {
  const { socketPath, lockPath } = workerPaths(root);
  const holder = await lockHolder(lockPath);
  if (holder === undefined) {
    await rm(socketPath, { force: true });
    await rm(lockPath, { force: true });
    return;
  }
  if (holder === process.pid) {
    return;
  }
  try {
    process.kill(holder, 'SIGTERM');
  } catch (error) {
    if (!hasCode(error, 'ESRCH')) {
      throw error;
    }
  }
  const deadline = Date.now() + timeoutMs;
  while (alive(holder)) {
    if (Date.now() >= deadline) {
      throw new Error(`the worker ${holder} did not stop within ${timeoutMs} ms`);
    }
    await sleep(25);
  }
  if ((await lockHolder(lockPath)) === undefined) {
    await rm(socketPath, { force: true });
    await rm(lockPath, { force: true });
  }
}

async function daemonPids(home: string): Promise<number[]> {
  try {
    const { stdout } = await promisify(execFile)('ps', ['eww', '-ax', '-o', 'pid=,command=']);
    const suffix = `HOME=${home}`;
    return stdout.split('\n').flatMap((line) => {
      if (
        (!line.includes(` ${suffix} `) && !line.endsWith(` ${suffix}`)) ||
        !/cli\.mts daemon\b/.test(line)
      ) {
        return [];
      }
      const match = /^\s*(\d+)\s+/.exec(line);
      return match === null ? [] : [Number(match[1])];
    });
  } catch {
    return [];
  }
}

export async function stopDaemon(home = homedir(), timeoutMs = 5_000): Promise<void> {
  const { socketPath, lockPath, logPath } = daemonPaths(home);
  const pids = new Set(await daemonPids(home));
  const holder = await lockHolder(lockPath);
  if (holder !== undefined && holder !== process.pid) {
    pids.add(holder);
  }
  const deadline = Date.now() + timeoutMs;
  if (pids.size === 0 && existsSync(logPath)) {
    while (pids.size === 0 && Date.now() < deadline) {
      await sleep(25);
      const started = await lockHolder(lockPath);
      if (started !== undefined && started !== process.pid) {
        pids.add(started);
      }
    }
  }
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch (error) {
      if (!hasCode(error, 'ESRCH')) {
        throw error;
      }
    }
  }
  for (const pid of pids) {
    while (alive(pid)) {
      if (Date.now() >= deadline) {
        throw new Error(`the next-issue daemon ${pid} did not stop within ${timeoutMs} ms`);
      }
      await sleep(25);
    }
  }
  if ((await lockHolder(lockPath)) === undefined) {
    await rm(socketPath, { force: true });
    await rm(lockPath, { force: true });
    await rm(logPath, { force: true });
  }
}
