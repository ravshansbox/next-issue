import { appendFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { startWorker } from '../src/worker/serve.mts';
import { workerPaths } from '../src/shared/worker-paths.mts';

const root = process.cwd();
const { logPath: _logPath, ...paths } = workerPaths(root);
const version = process.argv[2] ?? '2.1.0';
const runLog = process.argv[5];
if (runLog !== undefined) {
  appendFileSync(runLog, `${JSON.stringify({ kind: 'run.start', version })}\n`);
}
await delay(Number(process.argv[4] ?? '0'));
const started = await startWorker({
  root,
  ...paths,
  version,
  runRepo: (_root, args, controls) =>
    new Promise((resolve) => {
      const timer = setInterval(() => {
        if (controls.interrupts.afterIssue()) {
          clearInterval(timer);
          controls.output?.(
            `stopped: watching ${args.watch ? 'on' : 'off'}, hunting ${args.hunt ? 'on' : 'off'}\n`,
          );
          resolve(Number(process.argv[3] ?? '0'));
        }
      }, 20);
    }),
});
if (started !== undefined) {
  await started.closed;
}
