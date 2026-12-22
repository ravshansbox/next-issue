import { rm } from 'node:fs/promises';
import { hasCode } from '../src/shared/errors.mts';
import { lockHolder } from '../src/shared/lock.mts';
import { workerPaths } from '../src/shared/worker-paths.mts';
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
