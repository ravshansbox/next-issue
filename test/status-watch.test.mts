import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { expect, type TestContext, test } from 'vitest';
import { fileURLToPath } from 'node:url';
import { packageVersion } from '../src/shared/version.mts';
import { workerPaths } from '../src/shared/worker-paths.mts';
import { startWorker } from '../src/worker/serve.mts';
import { repository, until } from './helpers.mts';
import { screen } from './screen.mts';
import { tempDir } from './temp-dir.mts';
import { connect, fakeRuns } from './worker-harness.mts';

const CLI = fileURLToPath(new URL('../src/cli.mts', import.meta.url));

const ROWS = 24;
const COLUMNS = 200;
const NO_RUN = ['no run is going in this repository'];
const REFRESHED = { timeout: 15_000, interval: 50 };

async function watchInTerminal(t: TestContext, root: string) {
  const script = join(await tempDir(), 'run.sh');
  await writeFile(
    script,
    `stty rows ${ROWS} cols ${COLUMNS}; trap : INT; "${process.execPath}" "${CLI}" status --watch; echo "exit=$?"`,
  );
  const child = spawn(
    'sh',
    [
      '-c',
      process.platform === 'darwin'
        ? `cat | script -q /dev/null sh "${script}"`
        : `cat | script -qfc 'sh "${script}"' /dev/null`,
    ],
    { cwd: root },
  );
  let output = '';
  const redraws: number[] = [];
  child.stdout.on('data', (chunk) => {
    output += chunk;
    while (redraws.length < output.split('\x1b[2J').length - 1) {
      redraws.push(performance.now());
    }
  });
  const exited = (): boolean => /exit=\d+/.test(output);
  const interrupt = async (): Promise<void> => {
    child.stdin.write('\x03');
    await until(exited, 'the shell to get control back after Ctrl+C');
  };
  t.onTestFinished(async () => {
    if (!exited()) {
      await interrupt().catch(() => undefined);
    }
    child.stdin.end();
    child.kill('SIGKILL');
  });
  return { screen: () => screen(output, ROWS, COLUMNS), redraws, exited, interrupt };
}

async function fakeWorker(t: TestContext, root: string) {
  const { logPath: _logPath, ...paths } = workerPaths(root);
  const fake = fakeRuns();
  const worker = (await startWorker({
    root,
    ...paths,
    version: await packageVersion(),
    runRepo: fake.runRepo,
  }))!;
  expect(worker).toBeTruthy();
  t.onTestFinished(async () => {
    await worker.close();
  });
  return { fake, worker };
}

async function startRun(t: TestContext, root: string) {
  const { fake, worker } = await fakeWorker(t, root);
  const other = await connect(t, workerPaths(root).socketPath);
  other.send({ type: 'start', root });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'running');
  return { fake, worker, other, controls: fake.controls() };
}

async function runLines(...rest: string[]): Promise<string[]> {
  const version = await packageVersion();
  return [
    `client: ${version}`,
    `worker: ${version}`,
    'state: running',
    'watching: on',
    'hunting: off',
    ...rest,
  ];
}

test('a user who runs status --watch in a terminal sees the status of the going run, then each change redrawn in place with no stale line or scrolling when the output shrinks', async (t) => {
  const root = await repository('git@github.com:acme/watched.git');
  const { fake, controls } = await startRun(t, root);
  controls.onEvent!({ kind: 'issues', open: 3, waiting: [612] });
  controls.onEvent!({ kind: 'issue.start', issue: 624 });
  controls.onEvent!({ kind: 'review.start', issue: 624, round: 2 });
  controls.onEvent!({ kind: 'issue.start', issue: 625 });
  const terminal = await watchInTerminal(t, root);
  await expect
    .poll(() => terminal.screen().lines, REFRESHED)
    .toStrictEqual(
      await runLines(
        'waiting for a person: #612',
        'issues:',
        '  #624 reviewing (round 2)',
        '  #625 starting',
      ),
    );

  controls.onEvent!({ kind: 'issues', open: 1 });
  controls.onEvent!({ kind: 'issue.end', issue: 624 });
  await expect
    .poll(() => terminal.screen().lines, REFRESHED)
    .toStrictEqual(await runLines('issues:', '  #625 starting'));
  expect(terminal.screen().scrolled).toBe(0);
  expect(terminal.exited()).toBe(false);
  fake.finish();
});

test('a user who leaves status --watch open while nothing else happens sees the time to the next look count down', async (t) => {
  const root = await repository('git@github.com:acme/watched.git');
  const { fake, other, controls } = await startRun(t, root);
  const ts = new Date(Date.now() - 52_000).toISOString();
  controls.onEvent!({ kind: 'watch.wait', minutes: 2, ts });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.nextLook !== undefined);
  const terminal = await watchInTerminal(t, root);
  await expect
    .poll(() => terminal.screen().lines, REFRESHED)
    .toStrictEqual(await runLines('issues: none, next look in 2 minutes'));
  await expect
    .poll(() => terminal.screen().lines, REFRESHED)
    .toStrictEqual(await runLines('issues: none, next look in 1 minute'));
  expect(terminal.screen().scrolled).toBe(0);
  fake.finish();
});

test('a user who runs status --watch with no run sees the no-run message stay open, and each new run in the repository appear after a run ends or the worker stops', async (t) => {
  const root = await repository('git@github.com:acme/watched.git');
  const terminal = await watchInTerminal(t, root);
  const shows = async (lines: string[]): Promise<void> => {
    await expect.poll(() => terminal.screen().lines, REFRESHED).toStrictEqual(lines);
    expect(terminal.exited()).toBe(false);
  };
  await shows(NO_RUN);
  await expect(readFile(workerPaths(root).logPath, 'utf8')).rejects.toThrow();

  const first = await startRun(t, root);
  await shows(await runLines('issues: none, looking for one'));
  first.fake.finish();
  await shows(NO_RUN);

  await first.worker.closed;
  const second = await startRun(t, root);
  await shows(await runLines('issues: none, looking for one'));
  await second.other.close();
  await second.worker.close();
  await shows(NO_RUN);

  const third = await startRun(t, root);
  third.controls.onEvent!({ kind: 'issue.start', issue: 641 });
  await shows(await runLines('issues:', '  #641 starting'));
  expect(terminal.screen().scrolled).toBe(0);
  third.fake.finish();
});

test('a user who runs status --watch with more running issues than the terminal has rows sees the top of the status without scrolling', async (t) => {
  const root = await repository('git@github.com:acme/watched.git');
  const { fake, controls } = await startRun(t, root);
  const issues = Array.from({ length: ROWS }, (_, index) => 700 + index);
  for (const issue of issues) {
    controls.onEvent!({ kind: 'issue.start', issue });
  }
  const terminal = await watchInTerminal(t, root);
  const all = await runLines('issues:', ...issues.map((issue) => `  #${issue} starting`));
  await expect.poll(() => terminal.screen().lines, REFRESHED).toStrictEqual(all.slice(0, ROWS));
  expect(terminal.screen().scrolled).toBe(0);
  fake.finish();
});

test('a user who presses Ctrl+C in status --watch gets the shell back with a visible cursor while the run goes on with its watch setting', async (t) => {
  const root = await repository('git@github.com:acme/watched.git');
  const { fake, controls } = await startRun(t, root);
  const terminal = await watchInTerminal(t, root);
  await expect
    .poll(() => terminal.screen().lines, REFRESHED)
    .toStrictEqual(await runLines('issues: none, looking for one'));
  await terminal.interrupt();
  expect(terminal.screen().cursorShown).toBe(true);
  expect(controls.interrupts.afterIssue()).toBe(false);
  expect(controls.watching?.on()).toBe(true);
  const after = await connect(t, workerPaths(root).socketPath);
  const runs = await after.next((value) => value.type === 'runs');
  expect(runs.type === 'runs' && runs.runs[root]?.status).toBe('running');
  fake.finish();
});

test('a user who leaves status --watch open sees the screen redrawn every second', async (t) => {
  const root = await repository('git@github.com:acme/watched.git');
  const terminal = await watchInTerminal(t, root);
  await expect.poll(() => terminal.redraws.length, REFRESHED).toBeGreaterThanOrEqual(6);
  const gaps = terminal.redraws
    .slice(1, 6)
    .map((redraw, index) => redraw - terminal.redraws[index]!)
    .sort((first, second) => first - second);
  expect(gaps[2]).toBeGreaterThan(800);
  expect(gaps[2]).toBeLessThan(1_800);
});

test(
  'a user who presses Ctrl+C while status --watch waits for a silent worker gets the shell back at once',
  { timeout: 30_000 },
  async (t) => {
    const root = await repository('git@github.com:acme/watched.git');
    const { socketPath } = workerPaths(root);
    await mkdir(dirname(socketPath), { recursive: true });
    const silent = createServer((socket) => socket.on('error', () => undefined));
    silent.listen(socketPath);
    await once(silent, 'listening');
    t.onTestFinished(() => void silent.close());
    const reading = once(silent, 'connection');
    const terminal = await watchInTerminal(t, root);
    await reading;
    const pressed = performance.now();
    await terminal.interrupt();
    expect(performance.now() - pressed).toBeLessThan(2_500);
    expect(terminal.screen().cursorShown).toBe(true);
  },
);
