import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { expect, test, type TestContext } from 'vitest';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { workerPaths } from '../src/shared/worker-paths.mts';
import { repository } from './helpers.mts';
import { tempDir } from './temp-dir.mts';

const CLI = fileURLToPath(new URL('../src/cli.mts', import.meta.url));
const ORIGIN = 'git@github.com:acme/start.git';

process.env.HOME = await tempDir();

function startCommand(t: TestContext, root: string, args: string[]) {
  const child = spawn(process.execPath, [CLI, 'start', ...args], { cwd: root, env: process.env });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const exited = new Promise<number | null>((resolve) => child.on('exit', resolve));
  t.onTestFinished(async () => {
    await child.kill('SIGKILL');
  });
  return { stdout: () => stdout, stderr: () => stderr, exited };
}

test('a user who runs start --cli claude --watch off on a going run in an older worker that lacks the cli in its progress gets the cannot-switch error, exit code 1 and no watch switch', async (t) => {
  const root = await repository(ORIGIN);
  const { socketPath } = workerPaths(root);
  await mkdir(dirname(socketPath), { recursive: true });
  const progress = { status: 'running', watching: true, hunting: false, issues: [] };
  let watched = false;
  const server = new WebSocketServer({ server: createServer().listen(socketPath) });
  t.onTestFinished(async () => {
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  });
  t.onTestFinished(async () => {
    await server.options.server?.close();
  });
  server.on('connection', (socket) => {
    socket.send(JSON.stringify({ type: 'hello', version: '0.0.0-old' }));
    socket.send(JSON.stringify({ type: 'runs', runs: { [root]: progress } }));
    socket.on('message', (data) => {
      const value = JSON.parse(String(data));
      if (value.type === 'start') {
        socket.send(
          JSON.stringify({
            type: 'error',
            root,
            message: 'a run is going in this repository already',
          }),
        );
      } else if (value.type === 'watch') {
        watched = true;
        Object.assign(progress, { watching: value.on, hunting: false });
        socket.send(JSON.stringify({ type: 'runs', runs: { [root]: progress } }));
      }
    });
  });
  const started = startCommand(t, root, ['--cli', 'claude', '--watch', 'off']);
  const code = await started.exited;
  expect(code, started.stderr()).toBe(1);
  expect(started.stderr()).toMatch(
    /the worker of the going run is older than next-issue, so it cannot switch the CLI\. Stop the run, then start it again/,
  );
  expect(watched).toBe(false);
});
