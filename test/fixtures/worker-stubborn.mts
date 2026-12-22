import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { processStart } from '../../src/shared/lock.mts';

const root = process.env.WORKER_ROOT;
if (root === undefined) {
  throw new Error('WORKER_ROOT is not set');
}
const directory = join(root, '.next-issue');
await mkdir(directory, { recursive: true });
await writeFile(
  join(directory, 'worker.lock'),
  `${process.pid} ${await processStart(process.pid)}\n`,
);
process.on('SIGTERM', () => undefined);
process.stdout.write(`ready ${process.pid}\n`);
setInterval(() => undefined, 1_000);
