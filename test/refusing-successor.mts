import { createConnection } from 'node:net';
import { WebSocket } from 'ws';
import type { RunSummary } from '../src/shared/summary.mts';
import { workerPaths } from '../src/shared/worker-paths.mts';
import { startWorker } from '../src/worker/serve.mts';

const root = process.cwd();
const { logPath: _logPath, ...paths } = workerPaths(root);
let finish: (code: number) => void = () => undefined;
let startRun: () => void = () => undefined;
const runStarted = new Promise<void>((resolve) => {
  startRun = resolve;
});
let ended: ((summary: RunSummary) => void) | undefined;
const started = await startWorker({
  root,
  ...paths,
  version: '2.1.0',
  endSendMs: 60_000,
  runRepo: (_root, _args, controls) => {
    ended = controls.ended;
    startRun();
    return new Promise((resolve) => {
      finish = resolve;
    });
  },
});
if (started === undefined) {
  process.exit(1);
}
const raw = createConnection(paths.socketPath);
const slow = new WebSocket('ws://localhost/', { createConnection: () => raw });
await new Promise<void>((resolve) => slow.once('open', () => resolve()));
raw.pause();
const client = new WebSocket('ws://localhost/', {
  createConnection: () => createConnection(paths.socketPath),
});
await new Promise<void>((resolve, reject) => {
  client.once('open', () => resolve());
  client.once('error', reject);
});
client.send(JSON.stringify({ type: 'start', root, args: ['--watch', 'on'] }));
await runStarted;
const summary: RunSummary = {
  runId: 'run',
  logFile: 'run.jsonl',
  roles: {},
  counts: {},
  total: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  issues: Array.from({ length: 8000 }, (_, index) => ({
    issue: index + 1,
    outcome: 'needs-human' as const,
    reason: 'x'.repeat(1000),
    ciFixes: 0,
    reviewRounds: 0,
    ms: 0,
  })),
};
ended?.(summary);
finish(0);
