import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'vitest';
import { stopWorker } from '../worker-process.mts';

const WORKER = fileURLToPath(new URL('./worker-serve.mts', import.meta.url));

test('a test that starts a real worker and then fails leaves teardown to stop and await it', async (t) => {
  const root = process.env.TEARDOWN_ROOT;
  const pidFile = process.env.TEARDOWN_PID_FILE;
  if (root === undefined || pidFile === undefined) {
    throw new Error('TEARDOWN_ROOT and TEARDOWN_PID_FILE must be set');
  }
  const child = spawn(process.execPath, [WORKER], {
    env: { ...process.env, WORKER_ROOT: root },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  const deadline = Date.now() + 10_000;
  while (!stderr.includes('worker.start') && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  if (!stderr.includes('worker.start')) {
    child.kill('SIGKILL');
    throw new Error(`the fixture worker did not start: ${stderr}`);
  }
  t.onTestFinished(async () => {
    await stopWorker(root);
  });
  await writeFile(pidFile, String(child.pid));
  if (process.env.TEARDOWN_FAIL === '1') {
    throw new Error('an intentional test failure');
  }
});
