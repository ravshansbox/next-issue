import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { processStart } from '../../src/shared/lock.mts';

const root = process.env.WORKER_ROOT;
if (root === undefined) {
  throw new Error('WORKER_ROOT is not set');
}
const directory = join(root, '.next-issue');
const lockPath = join(directory, 'worker.lock');
const socketPath = join(directory, 'worker.sock');
await mkdir(directory, { recursive: true });
await writeFile(lockPath, `${process.pid} ${await processStart(process.pid)}\n`);
await writeFile(socketPath, '');
process.stdout.write(`ready ${process.pid}\n`);
process.on('SIGTERM', () => {
  void rm(lockPath, { force: true }).then(() =>
    rm(socketPath, { force: true }).then(() => {
      setTimeout(() => process.exit(0), 350);
    }),
  );
});
setInterval(() => undefined, 1_000);
