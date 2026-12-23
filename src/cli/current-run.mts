import { lstat } from 'node:fs/promises';
import { unlessMissing } from '../shared/files.mts';
import { lockHolder } from '../shared/lock.mts';
import type { Progress } from '../shared/protocol.mts';
import { findWorker } from '../shared/worker-client.mts';
import { workerPaths } from '../shared/worker-paths.mts';

export async function currentRun(root: string, command: string): Promise<Progress | undefined> {
  const { lockPath, socketPath } = workerPaths(root);
  const worker = (await unlessMissing(() => lstat(socketPath))) && (await findWorker(root));
  if (worker === undefined) {
    if ((await lockHolder(lockPath)) !== undefined) {
      throw new Error(
        `cannot ${command}: the worker holds the repository lock but is not answering`,
      );
    }
    return undefined;
  }
  const progress = worker.runs[root];
  worker.close();
  return progress;
}
