import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import {
  access,
  appendFile,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, type TestContext, test } from 'vitest';
import { createServer } from 'node:http';
import { promisify } from 'node:util';
import { WebSocketServer } from 'ws';
import { fileURLToPath } from 'node:url';
import { must } from '../src/shared/exec.mts';
import { processStart } from '../src/shared/lock.mts';
import { packageVersion } from '../src/shared/version.mts';
import { runsDir, stateDir } from '../src/shared/state.mts';
import { workerPaths } from '../src/shared/worker-paths.mts';
import { baseGh, idleGh, installGh } from './fake-gh.mts';
import {
  COMMANDS,
  linkedWorktree,
  personWorktree,
  repository,
  until,
  serveBase,
} from './helpers.mts';
import { tempDir } from './temp-dir.mts';
import { connect } from './worker-harness.mts';
import { stopWorker } from './worker-process.mts';

const CLI = fileURLToPath(new URL('../src/cli.mts', import.meta.url));

const EXCLUDED = [
  '.next-issue/',
  '.worktrees/',
  '.claude/skills/create-issue/',
  '.claude/skills/answer-hand-over/',
  '.agents/skills/create-issue/',
  '.agents/skills/answer-hand-over/',
] as const;

process.env.HOME = await tempDir();
await baseGh();

const ORIGIN = 'git@github.com:acme/cli.git';

async function serveWorker(t: TestContext, root: string, env: NodeJS.ProcessEnv = process.env) {
  const child = spawn(process.execPath, [CLI, 'serve'], { cwd: root, env });
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const exited = new Promise<NodeJS.Signals | null>((resolve) =>
    child.on('exit', (_code, signal) => resolve(signal)),
  );
  t.onTestFinished(async () => {
    await stopWorker(root);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
    }
    await exited;
  });
  for (let left = 600; left > 0 && !stderr.includes('worker.start'); left -= 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return { child, exited, stderr: () => stderr };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const TERMINAL_STDIN = '--import=data:text/javascript,process.stdin.isTTY=true';

async function initCommand(cwd: string, home?: string) {
  const child = promisify(execFile)(process.execPath, [TERMINAL_STDIN, CLI, 'init'], {
    cwd,
    env: { ...process.env, HOME: home ?? (await tempDir()) },
  });
  child.child.stdin?.end(`${Object.values(COMMANDS).join('\n')}\n\n`);
  return child;
}

async function configText(root: string): Promise<unknown> {
  return JSON.parse(await readFile(join(root, '.next-issue/config.json'), 'utf8'));
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

test('a user who runs init gets .next-issue/, .worktrees/ and the next-issue skill folders once in info/exclude and no .gitignore', async () => {
  const root = await repository();
  await initCommand(root);
  await initCommand(root).catch(() => undefined);
  const exclude = await readFile(join(root, '.git/info/exclude'), 'utf8');
  for (const entry of EXCLUDED) {
    expect(exclude.split('\n').filter((line) => line === entry).length, entry).toBe(1);
  }
  expect(await exists(join(root, '.gitignore'))).toBe(false);
});

function uninstallCommand(cwd: string, answer?: string) {
  const flags = answer === undefined ? [] : [TERMINAL_STDIN];
  const child = promisify(execFile)(process.execPath, [...flags, CLI, 'uninstall'], { cwd });
  if (answer !== undefined) {
    child.child.stderr?.once('data', () => child.child.stdin?.end(answer));
  }
  return child;
}

test('a user who uninstalls from a linked worktree removes only unedited untracked skills and unused owned exclusions', async () => {
  const root = await repository();
  const linked = await linkedWorktree(root);
  const exclude = join(root, '.git/info/exclude');
  const [state, worktrees, edited, tracked, removed, legacy] = EXCLUDED;
  await appendFile(exclude, `${legacy}\nunrelated/\n`);
  await initCommand(root);
  await appendFile(join(root, edited, 'SKILL.md'), '\nmy edits\n');
  await must('git', ['add', '-f', '--', tracked], { cwd: root });
  const staged = await must('git', ['diff', '--cached'], { cwd: root });
  await mkdir(join(linked, worktrees));
  await writeFile(join(linked, worktrees, 'mine'), 'keep');
  await mkdir(join(root, state, 'runs'));
  await writeFile(join(root, state, 'runs', 'history'), 'keep');
  await writeFile(join(root, '.gitignore'), 'untouched\n');

  const { stdout, stderr } = await uninstallCommand(linked, 'yes\n');
  expect(stderr).toMatch(/Delete \.next-issue\/config\.json/);
  expect(stdout).toMatch(/removed \.next-issue\/config\.json/);
  expect(stdout).toMatch(/kept .*ambiguous/);
  expect(await exists(join(root, state, 'config.json'))).toBe(false);
  expect(await readFile(join(root, edited, 'SKILL.md'), 'utf8')).toMatch(/my edits/);
  expect(await exists(join(root, tracked, 'SKILL.md'))).toBe(true);
  expect(await exists(join(root, removed))).toBe(false);
  expect(await exists(join(root, legacy))).toBe(false);
  expect(await readFile(join(linked, worktrees, 'mine'), 'utf8')).toBe('keep');
  expect(await readFile(join(root, state, 'runs', 'history'), 'utf8')).toBe('keep');
  expect(await readFile(join(root, '.gitignore'), 'utf8')).toBe('untouched\n');
  expect(await must('git', ['diff', '--cached'], { cwd: root })).toBe(staged);
  const entries = (await readFile(exclude, 'utf8')).split('\n');
  for (const entry of [state, worktrees, edited, tracked, legacy, 'unrelated/']) {
    expect(entries.includes(entry), entry).toBeTruthy();
  }
  expect(!entries.includes(removed)).toBeTruthy();
  const before = await readFile(exclude, 'utf8');
  await uninstallCommand(root);
  expect(await readFile(exclude, 'utf8')).toBe(before);
});

test('a user who uninstalls with a Finder .DS_Store in an unedited project skill gets it removed and an added file keeps another copy', async () => {
  const root = await repository();
  await initCommand(root);
  const removed = join(root, EXCLUDED[2]);
  const kept = join(root, EXCLUDED[3]);
  await writeFile(join(removed, '.DS_Store'), 'finder');
  await writeFile(join(kept, 'team.md'), 'team notes\n');

  await uninstallCommand(root, 'yes\n');

  expect(await exists(removed)).toBe(false);
  expect(await exists(kept)).toBe(true);
  expect(await readFile(join(kept, 'team.md'), 'utf8')).toBe('team notes\n');
});

test('a user who uninstalls after deleting a linked worktree removes unused owned exclusions and unedited skills', async () => {
  const root = await repository();
  const linked = await linkedWorktree(root);
  await initCommand(root);
  await rm(linked, { recursive: true });

  await uninstallCommand(root, 'yes\n');

  const entries = (await readFile(join(root, '.git/info/exclude'), 'utf8')).split('\n');
  for (const entry of EXCLUDED) {
    expect(!entries.includes(entry), entry).toBeTruthy();
    expect(!entries.includes(`# next-issue: ${entry}`), entry).toBeTruthy();
  }
  for (const folder of EXCLUDED.slice(2)) {
    expect(await exists(join(root, folder)), folder).toBe(false);
  }
});

test('a user who uninstalls without confirming keeps the config', async () => {
  const root = await repository();
  const before = await configText(root);
  for (const answer of ['no\n', '', undefined]) {
    const { stdout } = await uninstallCommand(root, answer);
    expect(stdout).toMatch(/kept \.next-issue\/config\.json/);
    expect(await configText(root)).toStrictEqual(before);
  }
});

test('a user who uninstalls during a running or stopping run sees a refusal and keeps the setup', async (t) => {
  const root = await repository();
  await initCommand(root);
  const { socketPath } = workerPaths(root);
  const server = new WebSocketServer({ server: createServer().listen(socketPath) });
  t.onTestFinished(async () => {
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  });
  t.onTestFinished(async () => {
    await server.options.server?.close();
  });
  let status = 'running';
  server.on('connection', (socket) => {
    socket.send(JSON.stringify({ type: 'runs', runs: { [root]: { status } } }));
  });
  const exclude = join(root, '.git/info/exclude');
  const before = await readFile(exclude, 'utf8');
  for (status of ['running', 'stopping']) {
    const error = await cliFails(['uninstall'], { cwd: root });
    expect(error?.code).toBe(1);
    expect(error!.stderr.includes(`run is ${status}`)).toBeTruthy();
    expect(await readFile(exclude, 'utf8')).toBe(before);
    expect(await exists(join(root, '.next-issue/config.json'))).toBe(true);
    for (const folder of EXCLUDED.slice(2)) {
      expect(await exists(join(root, folder, 'SKILL.md'))).toBe(true);
    }
  }
});

test('a user who runs init in a linked worktree gets the entries in the shared info/exclude and the config in the main worktree', async () => {
  const root = await repository();
  const linked = await linkedWorktree(root);
  await initCommand(linked);
  const exclude = await readFile(join(root, '.git/info/exclude'), 'utf8');
  expect(exclude).toMatch(/^\.next-issue\/$/m);
  expect(exclude).toMatch(/^\.worktrees\/$/m);
  expect(await exists(join(root, '.next-issue/config.json'))).toBe(true);
  expect(await exists(join(linked, '.next-issue'))).toBe(false);
});

test('a user who runs init sees .next-issue/ removed from .gitignore and other lines, .worktrees/ and .claude/worktrees/ included, kept', async () => {
  const root = await repository();
  await writeFile(
    join(root, '.gitignore'),
    'node_modules/\n.next-issue/\n  dist/\n.worktrees/\n.claude/worktrees/\n',
  );
  await initCommand(root);
  expect(await readFile(join(root, '.gitignore'), 'utf8')).toBe(
    'node_modules/\n  dist/\n.worktrees/\n.claude/worktrees/\n',
  );
});

test('a user who runs init keeps a .claude/worktrees/ line in info/exclude and gets .worktrees/ added', async () => {
  const root = await repository();
  await appendFile(join(root, '.git/info/exclude'), '.claude/worktrees/\n');
  await initCommand(root);
  const exclude = await readFile(join(root, '.git/info/exclude'), 'utf8');
  expect(exclude.split('\n').filter((line) => line === '.claude/worktrees/').length).toBe(1);
  expect(exclude.split('\n').filter((line) => line === '.worktrees/').length).toBe(1);
});

test('a user who runs init sees a .gitignore deleted when only next-issue entries were in it', async () => {
  const root = await repository();
  await writeFile(join(root, '.gitignore'), '.next-issue/\n');
  await initCommand(root);
  expect(await exists(join(root, '.gitignore'))).toBe(false);
});

test('a user who runs init outside a git repository gets an error, a non-zero exit code and no file', async () => {
  const root = await tempDir();
  await expect(initCommand(root)).rejects.toThrow(
    expect.toSatisfy((error: { code: number; stderr: string }) => {
      expect(error.code).not.toBe(0);
      expect(error.stderr).toMatch(/not a git repository/);
      return true;
    }),
  );
  expect(await readdir(root)).toStrictEqual([]);
});

test('a user who runs init gets the config at .next-issue/config.json and output that names it and info/exclude', async () => {
  const root = await repository();
  const { stdout } = await initCommand(root);
  expect(await exists(join(root, '.next-issue/config.json'))).toBe(true);
  expect(await exists(join(root, 'next-issue.config.json'))).toBe(false);
  expect(stdout).toMatch(/\.next-issue\/config\.json/);
  expect(stdout).toMatch(/added \.next-issue\/ to .*info\/exclude/);
  expect(stdout).toMatch(/added \.worktrees\/ to .*info\/exclude/);
});

test('a user who runs init with a root next-issue.config.json sees it moved to .next-issue/config.json with the commands they answer', async () => {
  const root = await repository();
  await writeFile(join(root, 'next-issue.config.json'), '{ "maxCiFixes": 9 }\n');
  const { stdout } = await initCommand(root);
  expect(await exists(join(root, 'next-issue.config.json'))).toBe(false);
  expect(await configText(root)).toStrictEqual({ commands: COMMANDS, maxCiFixes: 9 });
  expect(stdout).toMatch(/moved next-issue\.config\.json to .*\.next-issue\/config\.json/);
});

test('a user who runs init with a root next-issue.config.json and a .next-issue/config.json gets the old file moved over the new one, sees moved and exit code 0', async () => {
  const root = await repository();
  await writeFile(join(root, '.next-issue/config.json'), '{ "maxCiFixes": 4 }\n');
  await writeFile(join(root, 'next-issue.config.json'), '{ "maxCiFixes": 9 }\n');
  const { stdout } = await initCommand(root);
  expect(await exists(join(root, 'next-issue.config.json'))).toBe(false);
  expect(await configText(root)).toStrictEqual({ commands: COMMANDS, maxCiFixes: 9 });
  expect(stdout).toMatch(
    new RegExp(`moved next-issue\\.config\\.json to ${join(root, '.next-issue/config.json')}\n`),
  );
});

const CLEAN_CONFIG = {
  labels: { done: 'shipped' },
  maxCiFixes: 3,
  models: { fixer: 'f' },
};

const UNKNOWN_ENTRIES = [
  { config: { foo: 1 }, error: 'field: foo' },
  { config: { labels: { blocked: 'x' } }, error: 'label name: blocked' },
  { config: { models: { implementor: 'm' } }, error: 'model role: implementor' },
];

async function writeConfig(root: string, value: unknown): Promise<string> {
  const path = join(root, '.next-issue/config.json');
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify({ commands: COMMANDS, ...(value as object) }));
  return path;
}

test('a user who runs init with an unknown field in a root next-issue.config.json sees the file moved with the commands added, an error that names the field, exit code 1, no info/exclude entry and no skill installed', async () => {
  const root = await repository();
  const home = await tempDir();
  await writeFile(
    join(root, 'next-issue.config.json'),
    JSON.stringify({ ...CLEAN_CONFIG, foo: 1 }),
  );
  const error = await initCommand(root, home).then(
    () => undefined,
    (failure: { code: number; stderr: string }) => failure,
  );
  expect(error?.code).toBe(1);
  expect(error?.stderr ?? '').toMatch(/\.next-issue\/config\.json holds an unknown field: foo/);
  expect(await configText(root)).toStrictEqual({ ...CLEAN_CONFIG, foo: 1, commands: COMMANDS });
  expect(await readFile(join(root, '.git/info/exclude'), 'utf8')).not.toMatch(/\.next-issue\//);
  expect(await readdir(home)).toStrictEqual([]);
});

test('a user who runs init with only known fields in a root next-issue.config.json sees the file moved with only the commands added', async () => {
  const root = await repository();
  await writeFile(join(root, 'next-issue.config.json'), JSON.stringify(CLEAN_CONFIG));
  await initCommand(root);
  expect(await configText(root)).toStrictEqual({ ...CLEAN_CONFIG, commands: COMMANDS });
});

test('a user who runs another command with a root next-issue.config.json gets an error that the config moved and says to run npx -y next-issue@latest init', async () => {
  const root = await repository();
  await writeFile(join(root, 'next-issue.config.json'), '{}\n');
  await expect(promisify(execFile)(process.execPath, [CLI, 'stop'], { cwd: root })).rejects.toThrow(
    expect.toSatisfy((error: { code: number; stderr: string }) => {
      expect(error.code).not.toBe(0);
      expect(error.stderr).toMatch(
        /moved to \.next-issue\/config\.json\. Run `npx -y next-issue@latest init` to move it\./,
      );
      return true;
    }),
  );
});

test('a user who starts a watch run with no open issue sees start exit with 0 and one wait of 1 minute in the worker log', async (t) => {
  const root = await repository();
  await watchingRun(t, root);
  const waits = readFileSync(workerPaths(root).logPath, 'utf8')
    .split('\n')
    .filter((line) => line.includes('watch.wait'))
    .map((line) => line.replace(/^\S+ /, ''));
  expect(waits).toStrictEqual(['watch.wait minutes=1']);
});

test('a user who follows the logs of a watch run whose worker gets SIGTERM sees worker.exit with reason SIGTERM', async (t) => {
  const root = await repository();
  await watchingRun(t, root);
  const pid = Number((await readFile(workerPaths(root).lockPath, 'utf8')).split(' ')[0]);
  process.kill(pid, 'SIGTERM');
  await until(() => !alive(pid), 'the worker to exit');
  const { child, read } = followLogs(root, []);
  t.onTestFinished(async () => {
    await child.kill('SIGKILL');
  });
  await until(() => read().includes('worker.exit'), 'the worker exit in the logs');
  expect(read()).toMatch(/^\d\d:\d\d:\d\d worker\.exit reason=SIGTERM code=143$/m);
});

test('a user who runs status while a watch run with no open issue waits sees when the worker looks again', async (t) => {
  const root = await repository();
  await watchingRun(t, root);
  const { stdout } = await promisify(execFile)(process.execPath, [CLI, 'status'], { cwd: root });
  expect(stdout.split('\n')[6]).toBe('hunt severity: medium');
  expect(stdout.split('\n')[7]).toBe('issues: none, next look in 1 minute');
});

const STARTED = /^the run started in the worker/m;

const HELD =
  /^the next-issue worker exited before it listened: exit code 1 \(see \.next-issue\/worker\.log\)$/m;

async function holdLock(root: string, pid: number): Promise<string> {
  await mkdir(stateDir(root), { recursive: true });
  const lock = `${pid} ${await processStart(pid)}\n`;
  await writeFile(workerPaths(root).lockPath, lock);
  return lock;
}

async function markingGh(t: TestContext): Promise<string> {
  const bin = await tempDir();
  const called = join(bin, 'called');
  await installGh(
    t,
    bin,
    `#!/bin/sh
case "$1 $2" in
  "repo view") echo '{"defaultBranchRef":{"name":"main"}}' ;;
  *) touch "${called}"; exit 1 ;;
esac
`,
  );
  return called;
}

async function refusedRun(t: TestContext, root: string, cwd = root) {
  const lockPath = workerPaths(root).lockPath;
  const lock = await readFile(lockPath, 'utf8');
  const called = await markingGh(t);
  const error = await promisify(execFile)(process.execPath, [CLI, 'start'], { cwd }).then(
    () => undefined,
    (failure: { code: number; stderr: string }) => failure,
  );
  expect(error?.code).toBe(1);
  expect(await exists(called)).toBe(false);
  expect(await readFile(lockPath, 'utf8')).toBe(lock);
  return error?.stderr ?? '';
}

async function watchingRun(t: TestContext, root: string) {
  await must('git', ['remote', 'add', 'origin', 'git@github.com:acme/watch.git'], {
    cwd: root,
  });
  await serveBase(root);
  const env = await idleGh(t);
  t.onTestFinished(() => stopWorker(root));
  const { stderr } = await promisify(execFile)(process.execPath, [CLI, 'start', '--watch', 'on'], {
    cwd: root,
    env,
  });
  const log = workerPaths(root).logPath;
  await until(() => readFileSync(log, 'utf8').includes('watch.wait'), 'the wait after the pass');
  return stderr;
}

function configCommand(root: string, argv: string[]) {
  return promisify(execFile)(process.execPath, [CLI, ...argv], { cwd: root });
}

test('a user who runs get concurrency sees its value, and get with no key sees the whole config', async () => {
  const root = await repository();
  expect((await configCommand(root, ['get', 'concurrency'])).stdout).toBe('1\n');
  const whole = JSON.parse((await configCommand(root, ['get'])).stdout);
  expect(whole.concurrency).toBe(1);
  expect(whole.commands).toStrictEqual(COMMANDS);
});

test('a user who runs set concurrency 2 with no run going sees the number in the file, no output and exit code 0', async () => {
  const root = await repository();
  const { stdout } = await configCommand(root, ['set', 'concurrency', '2']);
  expect(stdout).toBe('');
  expect(await configText(root)).toStrictEqual({ commands: COMMANDS, concurrency: 2 });
});

test('a user who runs get or set without .next-issue/config.json sees an error that says to run init and exit code 1', async () => {
  const root = await repository();
  await rm(join(root, '.next-issue/config.json'));
  for (const argv of [['get'], ['set', 'concurrency', '2']]) {
    await expect(configCommand(root, argv)).rejects.toThrow(
      expect.toSatisfy((error: { code: number; stderr: string }) => {
        expect(error.code).toBe(1);
        expect(error.stderr).toMatch(/run `npx -y next-issue@latest init` first/);
        return true;
      }),
    );
  }
  expect(await exists(join(root, '.next-issue/config.json'))).toBe(false);
});

test('a user who runs set while a run is going sees the file changed and that the change applies from the next run', async (t) => {
  const root = await repository();
  await watchingRun(t, root);
  const { stdout } = await configCommand(root, ['set', 'concurrency', '2']);
  expect(stdout).toBe('a run is going: the change applies from the next run\n');
  expect(((await configText(root)) as { concurrency: number }).concurrency).toBe(2);
});

test('a user who runs set while the worker does not answer sees the file changed, no output and exit code 0', async (t) => {
  const root = await repository();
  const { socketPath } = workerPaths(root);
  await mkdir(dirname(socketPath), { recursive: true });
  const server = new WebSocketServer({ server: createServer().listen(socketPath) });
  t.onTestFinished(async () => {
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  });
  t.onTestFinished(async () => {
    await server.options.server?.close();
  });
  const { stdout } = await configCommand(root, ['set', 'concurrency', '2']);
  expect(stdout).toBe('');
  expect(((await configText(root)) as { concurrency: number }).concurrency).toBe(2);
});

test('a user who runs refresh sees an unknown command error and exit code 1', async () => {
  const root = await repository();
  const error = await cliFails(['refresh'], { cwd: root });
  expect(error?.code).toBe(1);
  expect(error?.stderr ?? '').toMatch(/Unknown command: `refresh`/);
});

test('a user who starts a run without init gets .next-issue/, .worktrees/ and the next-issue skill folders in info/exclude, .next-issue/ out of .gitignore, and the config file unchanged', async (t) => {
  const root = await repository();
  const before = await readFile(join(root, '.next-issue/config.json'), 'utf8');
  await writeFile(join(root, '.gitignore'), 'node_modules/\n.next-issue/\n');
  await watchingRun(t, root);
  const exclude = await readFile(join(root, '.git/info/exclude'), 'utf8');
  for (const entry of EXCLUDED) {
    expect(exclude.split('\n').includes(entry), entry).toBeTruthy();
  }
  expect(await readFile(join(root, '.gitignore'), 'utf8')).toBe('node_modules/\n');
  expect(await configText(root)).toStrictEqual(JSON.parse(before));
});

test('a user whose .gitignore holds only .claude/worktrees/ starts a run and sees .gitignore unchanged and no removal note', async (t) => {
  const root = await repository();
  await writeFile(join(root, '.gitignore'), '.claude/worktrees/\n');
  const stderr = await watchingRun(t, root);
  expect(await readFile(join(root, '.gitignore'), 'utf8')).toBe('.claude/worktrees/\n');
  expect(stderr).not.toMatch(/removed .* from \.gitignore/);
});

test('a user who starts the worker without init gets .next-issue/ and .worktrees/ once in info/exclude, with their .claude/worktrees/ line kept', async (t) => {
  const root = await repository();
  await appendFile(join(root, '.git/info/exclude'), '.worktrees/\n.claude/worktrees/\n');
  await serveWorker(t, root);
  const exclude = await readFile(join(root, '.git/info/exclude'), 'utf8');
  expect(exclude.split('\n').filter((line) => line === '.next-issue/').length).toBe(1);
  expect(exclude.split('\n').filter((line) => line === '.worktrees/').length).toBe(1);
  expect(exclude.split('\n').filter((line) => line === '.claude/worktrees/').length).toBe(1);
});

test('a user who starts a run with their own worktree .worktrees/42 keeps it on branch 42 with its edited, untracked and ignored files, and sees no worktree named as removed', async (t) => {
  const root = await repository();
  const { assertKept } = await personWorktree(root);
  const stderr = await watchingRun(t, root);
  await assertKept();
  expect(stderr).not.toMatch(/removed old worktree|could not remove/);
});

test('a user who serves the repository with their own worktree .worktrees/42 keeps it on branch 42 with its edited, untracked and ignored files, and sees no worktree named as removed', async (t) => {
  const root = await repository();
  const { assertKept } = await personWorktree(root);
  const { stderr } = await serveWorker(t, root);
  await assertKept();
  expect(stderr()).not.toMatch(/removed old worktree|could not remove/);
});

for (const { config, error: named } of UNKNOWN_ENTRIES) {
  for (const command of ['start', 'serve']) {
    test(`a user who runs ${command} with the unknown ${named} in the config file sees an error that names it, exit code 1, the file unchanged and no issue read`, async (t) => {
      const root = await repository();
      const path = await writeConfig(root, config);
      const before = await readFile(path, 'utf8');
      const called = await markingGh(t);
      const error = await cliFails([command], { cwd: root, timeout: 10_000 });
      expect(error?.code).toBe(1);
      expect(error?.stderr ?? '').toMatch(
        new RegExp(`\\.next-issue/config\\.json holds an unknown ${named}`),
      );
      expect(await readFile(path, 'utf8')).toBe(before);
      expect(await exists(called)).toBe(false);
    });
  }
}

test('a user who runs next-issue start while another run of start is going in the repository sees the status of that run, exit code 0 and no issue read', async (t) => {
  const root = await repository();
  await watchingRun(t, root);
  const called = await markingGh(t);
  const { stderr } = await promisify(execFile)(process.execPath, [CLI, 'start'], { cwd: root });
  expect(stderr).toMatch(
    /^a run is going already\nclient: .*\nworker: .*\ncli: pi\nstate: running\nwatching: on\nhunting: off\n/m,
  );
  expect(await exists(called)).toBe(false);
});

test('a user who runs next-issue in a linked worktree while a process that does not listen holds worker.lock of the main worktree sees that the worker it started exited, exit code 1 and no issue read', async (t) => {
  const root = await repository(ORIGIN);
  const linked = await linkedWorktree(root);
  const other = spawn('sleep', ['30']);
  t.onTestFinished(async () => {
    await other.kill('SIGKILL');
  });
  await holdLock(root, other.pid!);
  expect(await refusedRun(t, root, linked)).toMatch(HELD);
  expect(await exists(join(linked, '.next-issue'))).toBe(false);
});

test('a user who serves a linked worktree while the worker of the main worktree is going sees that another worker is running', async (t) => {
  const root = await repository();
  const linked = await linkedWorktree(root);
  await serveWorker(t, root);
  const error = await promisify(execFile)(process.execPath, [CLI, 'serve'], { cwd: linked }).then(
    () => undefined,
    (failure: { code: number; stderr: string }) => failure,
  );
  expect(error?.code).toBe(1);
  expect(error?.stderr).toBe('another worker is running\n');
});

test('a user who serves the repository while another process holds worker.lock sees that another worker is running and gets no worker', async (t) => {
  const root = await repository();
  const other = spawn('sleep', ['30']);
  t.onTestFinished(async () => {
    await other.kill('SIGKILL');
  });
  const lock = await holdLock(root, other.pid!);
  const error = await promisify(execFile)(process.execPath, [CLI, 'serve'], { cwd: root }).then(
    () => undefined,
    (failure: { code: number; stderr: string }) => failure,
  );
  expect(error?.code).toBe(1);
  expect(error?.stderr ?? '').toMatch(/\nanother worker is running\n$/);
  expect(await exists(workerPaths(root).socketPath)).toBe(false);
  expect(await readFile(workerPaths(root).lockPath, 'utf8')).toBe(lock);
});

async function singleRun(t: TestContext, root: string) {
  t.onTestFinished(() => stopWorker(root));
  const { stderr } = await promisify(execFile)(process.execPath, [CLI, 'start', '--watch', 'off'], {
    cwd: root,
  });
  return stderr;
}

async function gone(path: string): Promise<boolean> {
  for (let left = 100; left > 0 && (await exists(path)); left -= 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !(await exists(path));
}

test('a user whose run ends finds no worker.lock left in the repository once the worker it started closes', async (t) => {
  const root = await repository(ORIGIN);
  expect(await singleRun(t, root)).toMatch(STARTED);
  expect(await gone(workerPaths(root).lockPath)).toBe(true);
});

test('a user who starts a run in a repository with no origin sees the error, exit code 1 and no worker started', async () => {
  const root = await repository();
  const error = await cliFails(['start'], { cwd: root });
  expect(error?.code).toBe(1);
  expect(error?.stderr ?? '').toMatch(/No such remote 'origin'/);
  expect(error?.stderr ?? '').not.toMatch(/^next-issue/m);
  expect(await exists(workerPaths(root).logPath)).toBe(false);
});

test('a user who runs next-issue over a worker.lock that a dead process left takes it over and leaves no worker.lock', async (t) => {
  const root = await repository(ORIGIN);
  const dead = spawn('true');
  await new Promise((resolve) => dead.on('exit', resolve));
  await mkdir(stateDir(root), { recursive: true });
  await writeFile(workerPaths(root).lockPath, `${dead.pid} gone\n`);
  const stderr = await singleRun(t, root);
  expect(stderr).not.toMatch(/exited before it listened/);
  expect(stderr).toMatch(STARTED);
  expect(await gone(workerPaths(root).lockPath)).toBe(true);
});

test('a user who stops the worker with SIGTERM sees it exit and remove its socket and lock files', async (t) => {
  const root = await repository();
  const { child, exited, stderr } = await serveWorker(t, root);
  expect(stderr()).toMatch(
    /^\d\d:\d\d:\d\d worker\.start version=\S+ pid=\d+ socket=.*\.next-issue\/worker\.sock$/m,
  );
  expect(stderr()).not.toMatch(/listening/);
  child.kill('SIGTERM');
  expect(await exited).toBe('SIGTERM');
  expect(await readdir(stateDir(root))).toStrictEqual(['config.json']);
});

test('a user whose terminal closes (SIGHUP) on a worker started by hand sees it exit and remove its socket and lock files', async (t) => {
  const root = await repository();
  const { child, exited } = await serveWorker(t, root);
  child.kill('SIGHUP');
  expect(await exited).toBe('SIGHUP');
  expect(await readdir(stateDir(root))).toStrictEqual(['config.json']);
});

test('a user who serves a repository whose socket path is too long sees an error that says so', async () => {
  const root = join(await tempDir(), 'a'.repeat(120));
  await mkdir(root);
  await must('git', ['init', '-q'], { cwd: root });
  await writeConfig(root, {});
  const error = await promisify(execFile)(process.execPath, [CLI, 'serve'], { cwd: root }).then(
    () => undefined,
    (failure: { code: number; stderr: string }) => failure,
  );
  expect(error?.code).toBe(1);
  expect(error?.stderr ?? '').toMatch(/the socket path .*worker\.sock is too long for this system/);
});

function event(index: number): string {
  return JSON.stringify({
    ts: '2026-01-02T03:04:05.000Z',
    runId: 'r',
    kind: `step${index}.end`,
    issue: 7,
    ms: index,
  });
}

async function runLog(lines: string[]): Promise<{ root: string; file: string }> {
  const root = await repository();
  const dir = runsDir(root);
  await mkdir(join(dir, '2026-01-02T03-04-05-000Z', 'sessions'), { recursive: true });
  await writeFile(join(dir, '2026-01-01T00-00-00-000Z.jsonl'), `${event(99)}\n`);
  const file = join(dir, '2026-01-02T03-04-05-000Z.jsonl');
  await writeFile(file, lines.map((line) => `${line}\n`).join(''));
  return { root, file };
}

function followLogs(
  root: string,
  extra: string[],
  options: { args?: string[]; env?: NodeJS.ProcessEnv } = {},
) {
  const child = spawn(process.execPath, [...(options.args ?? []), CLI, 'logs', ...extra], {
    cwd: root,
    env: options.env,
  });
  let stdout = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => (stdout += chunk));
  const exited = new Promise<number | null>((resolve) => child.on('exit', resolve));
  return { child, read: () => stdout, exited };
}

const LOGS_PROC_PRELOAD = new URL('./fixtures/logs-proc.mjs', import.meta.url).href;

function linuxLogsEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    LOGS_FORCE_LINUX: '1',
    LOGS_HIDE_PROC: '1',
    ...extra,
  };
}

async function installFakeTail(mode: 'gnu' | 'unsupported') {
  const bin = await tempDir();
  const pids = join(bin, 'pids');
  const watch = `if [ -z "$watched" ]; then
  while :; do sleep 0.05; done
fi
while kill -0 "$watched" 2>/dev/null; do
  if [ -n "\${TAIL_BREAK:-}" ] && [ -e "\${TAIL_BREAK}" ]; then
    kill -13 $$
  fi
  sleep 0.05
done
exit 0`;
  const unsupported = `echo "tail: unrecognized option" >&2
exit 1`;
  await writeFile(
    join(bin, 'tail'),
    `#!/bin/sh
printf '%s\\n' "$$" >> '${pids}'
watched=
while [ $# -gt 0 ]; do
  case "$1" in
    --pid=*) watched="\${1#--pid=}" ;;
    --pid) shift; watched="$1" ;;
  esac
  shift
done
${mode === 'unsupported' ? unsupported : watch}
`,
    { mode: 0o755 },
  );
  return { bin, pids };
}

function tailPids(path: string): number[] {
  try {
    return readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map(Number);
  } catch {
    return [];
  }
}

async function waitForTail(child: ReturnType<typeof followLogs>['child'], pids: string) {
  await until(
    () => child.exitCode !== null || tailPids(pids).length > 0,
    'the tail helper to start',
  );
  expect(child.exitCode).toBe(null);
  const [pid] = tailPids(pids);
  expect(pid).toBeTypeOf('number');
  return pid!;
}

test('a user who pipes logs sees every event of the newest run log rendered, then new ones, until Ctrl-C', async (t) => {
  const { root, file } = await runLog([event(1), event(2)]);
  const { child, read, exited } = followLogs(root, []);
  t.onTestFinished(async () => {
    await child.kill('SIGKILL');
  });
  await until(() => /step2\.end/.test(read()), 'step2.end in the output');
  await appendFile(file, `${event(3)}\n`);
  await until(() => /step3\.end/.test(read()), 'step3.end in the output');
  child.kill('SIGINT');
  expect(await exited).toBe(0);
  expect(
    read()
      .trimEnd()
      .split('\n')
      .map((line) => line.replace(/^\S+ /, '')),
  ).toStrictEqual(['#7 step1.end ms=1', '#7 step2.end ms=2', '#7 step3.end ms=3']);
});

const NEW_RUN = '2026-01-03T00-00-00-000Z.jsonl';

async function restart(file: string, lines: string[]): Promise<void> {
  await appendFile(file, `${event(2)}\n`);
  await writeFile(join(dirname(file), NEW_RUN), lines.map((line) => `${line}\n`).join(''));
}

test('a user who pipes logs sees the rest of the old run log, a new run marker, then the new run log when the worker restarts', async (t) => {
  const { root, file } = await runLog([event(1)]);
  const { child, read, exited } = followLogs(root, []);
  t.onTestFinished(async () => {
    await child.kill('SIGKILL');
  });
  await until(() => /step1\.end/.test(read()), 'step1.end in the output');
  await restart(file, [event(3)]);
  await until(() => /step3\.end/.test(read()), 'step3.end in the output');
  child.kill('SIGINT');
  expect(await exited).toBe(0);
  expect(
    read()
      .trimEnd()
      .split('\n')
      .map((line) => line.replace(/^\S+ #/, '#')),
  ).toStrictEqual([
    '#7 step1.end ms=1',
    '#7 step2.end ms=2',
    `— new run: ${NEW_RUN} —`,
    '#7 step3.end ms=3',
  ]);
});

test('a user who pipes logs sees multi-byte characters intact across a long line', async (t) => {
  const long = JSON.stringify({
    ts: '2026-01-02T03:04:05.000Z',
    kind: 'xy',
    text: 'é'.repeat(40000),
  });
  const { root } = await runLog([long]);
  const { child, read, exited } = followLogs(root, []);
  t.onTestFinished(async () => {
    await child.kill('SIGKILL');
  });
  await until(() => read().endsWith('\n'), 'a full line of output');
  child.kill('SIGINT');
  expect(await exited).toBe(0);
  expect(read()).toMatch(/^\S+ xy text=é{117}\.\.\.\n$/);
});

test('a user who pipes logs sees a title without its control characters and each run of whitespace as one space', async (t) => {
  const record = JSON.stringify({
    ts: '2026-01-02T03:04:05.000Z',
    issue: 1,
    kind: 'issue.start',
    title: 'a\u001b[31m b \u0007 c\u009bd\te\nf',
  });
  const { root } = await runLog([record]);
  const { child, read, exited } = followLogs(root, []);
  t.onTestFinished(async () => {
    await child.kill('SIGKILL');
  });
  await until(() => read().endsWith('\n'), 'a full line of output');
  child.kill('SIGINT');
  expect(await exited).toBe(0);
  expect(read()).toMatch(/^\S+ #1 issue\.start title=a\[31m b cd e f\n$/);
});

test('a user who pipes logs sees a tool call as the role and kind, the tool name and the long Bash command in full', async (t) => {
  const command = `echo ${'a'.repeat(300)}`;
  const long = JSON.stringify({
    ts: '2026-01-02T03:04:05.000Z',
    issue: 607,
    role: 'fixer',
    kind: 'tool',
    tool: 'Bash',
    command,
  });
  const { root } = await runLog([long]);
  const { child, read, exited } = followLogs(root, []);
  t.onTestFinished(async () => {
    await child.kill('SIGKILL');
  });
  await until(() => read().endsWith('\n'), 'a full line of output');
  child.kill('SIGINT');
  expect(await exited).toBe(0);
  expect(read()).toMatch(new RegExp(`^\\S+ #607 fixer\\.tool name=Bash command=${command}\\n$`));
});

test('a user who pipes logs sees the role of an agent event before its kind and not among its fields', async (t) => {
  const usage = JSON.stringify({
    ts: '2026-01-02T03:04:05.000Z',
    issue: 607,
    role: 'fixer',
    kind: 'usage',
    ms: 5,
  });
  const failed = JSON.stringify({
    ts: '2026-01-02T03:04:05.000Z',
    issue: 607,
    role: 'fixer',
    kind: 'tool.error',
    tool: 'Bash',
  });
  const { root } = await runLog([usage, failed]);
  const { child, read, exited } = followLogs(root, []);
  t.onTestFinished(async () => {
    await child.kill('SIGKILL');
  });
  await until(() => /tool\.error/.test(read()), 'tool.error in the output');
  child.kill('SIGINT');
  expect(await exited).toBe(0);
  expect(
    read()
      .trimEnd()
      .split('\n')
      .map((line) => line.replace(/^\S+ /, '')),
  ).toStrictEqual(['#607 fixer.usage ms=5', '#607 fixer.tool.error name=Bash']);
});

test('a user who pipes logs sees the valid events rendered and the line that is not JSON skipped', async (t) => {
  const { root } = await runLog([event(1), 'not json', event(2)]);
  const { child, read, exited } = followLogs(root, []);
  t.onTestFinished(async () => {
    await child.kill('SIGKILL');
  });
  await until(() => /step2\.end/.test(read()), 'step2.end in the output');
  child.kill('SIGINT');
  expect(await exited).toBe(0);
  expect(read()).not.toMatch(/not json/);
  expect(read()).toMatch(/step1\.end/);
});

test('a user whose reader closes the pipe sees logs exit with 0 at the next event', async (t) => {
  const { root, file } = await runLog([event(1)]);
  const child = spawn(
    'sh',
    ['-c', `{ "${process.execPath}" "${CLI}" logs; echo "exit=$?" >&2; } | head -n 1`],
    { cwd: root },
  );
  t.onTestFinished(async () => {
    await child.kill('SIGKILL');
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  await until(() => /step1\.end/.test(stdout), 'step1.end on stdout');
  await appendFile(file, `${event(2)}\n${event(3)}\n`);
  await until(() => /exit=\d+/.test(stderr), 'the exit line');
  expect(stderr).toBe('exit=0\n');
});

test('a user whose reader closes the pipe sees logs exit with 0 while the run adds no events', async (t) => {
  const { root } = await runLog([event(1)]);
  const child = spawn(
    'sh',
    ['-c', `{ "${process.execPath}" "${CLI}" logs; echo "exit=$?" >&2; } | head -n 1`],
    { cwd: root },
  );
  t.onTestFinished(async () => {
    await child.kill('SIGKILL');
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  await until(() => /exit=\d+/.test(stderr), 'the exit line');
  expect(stderr).toBe('exit=0\n');
});

test('a user on Linux with a live reader that logs cannot inspect sees logs keep following without scanning /proc for readers', async (t) => {
  const { root, file } = await runLog([event(1)]);
  const tail = await installFakeTail('gnu');
  const marker = join(tail.bin, 'proc-scan');
  const { child, read, exited } = followLogs(root, [], {
    args: ['--import', LOGS_PROC_PRELOAD],
    env: linuxLogsEnv({
      PATH: `${tail.bin}:${process.env.PATH}`,
      LOGS_PROC_MARKER: marker,
    }),
  });
  let helper: number | undefined;
  t.onTestFinished(async () => {
    if (helper !== undefined && alive(helper)) {
      process.kill(helper, 'SIGKILL');
    }
    await child.kill('SIGKILL');
  });
  await until(() => /step1\.end/.test(read()) || child.exitCode !== null, 'step1.end or exit');
  expect(child.exitCode).toBe(null);
  helper = await waitForTail(child, tail.pids);
  await appendFile(file, `${event(2)}\n`);
  await until(() => /step2\.end/.test(read()) || child.exitCode !== null, 'step2.end or exit');
  expect(read()).toMatch(/step2\.end/);
  expect(existsSync(marker)).toBe(false);
  child.kill('SIGINT');
  expect(await exited).toBe(0);
});

test('a user on Linux with GNU tail whose reader closes the pipe while the run adds no events sees logs exit with 0', async (t) => {
  const { root } = await runLog([event(1)]);
  const tail = await installFakeTail('gnu');
  const breakFile = join(tail.bin, 'break');
  const { child, read, exited } = followLogs(root, [], {
    args: ['--import', LOGS_PROC_PRELOAD],
    env: linuxLogsEnv({
      PATH: `${tail.bin}:${process.env.PATH}`,
      TAIL_BREAK: breakFile,
    }),
  });
  let helper: number | undefined;
  t.onTestFinished(async () => {
    if (helper !== undefined && alive(helper)) {
      process.kill(helper, 'SIGKILL');
    }
    await child.kill('SIGKILL');
  });
  await until(() => /step1\.end/.test(read()) || child.exitCode !== null, 'step1.end or exit');
  expect(child.exitCode).toBe(null);
  helper = await waitForTail(child, tail.pids);
  child.stdout.destroy();
  await writeFile(breakFile, '');
  expect(await exited).toBe(0);
  await until(() => !alive(helper!), 'the tail helper to exit');
});

test('a user on Linux without tail sees logs keep following and exit with 0 at the next event after the reader closes', async (t) => {
  const { root, file } = await runLog([event(1)]);
  const bin = await tempDir();
  const { stdout } = await promisify(execFile)('sh', ['-c', 'command -v git']);
  await writeFile(join(bin, 'git'), `#!/bin/sh\nexec '${stdout.trim()}' "$@"\n`, {
    mode: 0o755,
  });
  const { child, read, exited } = followLogs(root, [], {
    args: ['--import', LOGS_PROC_PRELOAD],
    env: linuxLogsEnv({ PATH: bin }),
  });
  t.onTestFinished(async () => {
    await child.kill('SIGKILL');
  });
  await until(() => /step1\.end/.test(read()) || child.exitCode !== null, 'step1.end or exit');
  expect(child.exitCode).toBe(null);
  await appendFile(file, `${event(2)}\n`);
  await until(() => /step2\.end/.test(read()) || child.exitCode !== null, 'step2.end or exit');
  expect(read()).toMatch(/step2\.end/);
  child.stdout.destroy();
  await appendFile(file, `${event(3)}\n`);
  expect(await exited).toBe(0);
});

test('a user on Linux whose tail does not support the options sees logs keep following and exit with 0 at the next event after the reader closes', async (t) => {
  const { root, file } = await runLog([event(1)]);
  const tail = await installFakeTail('unsupported');
  const { child, read, exited } = followLogs(root, [], {
    args: ['--import', LOGS_PROC_PRELOAD],
    env: linuxLogsEnv({ PATH: `${tail.bin}:${process.env.PATH}` }),
  });
  t.onTestFinished(async () => {
    await child.kill('SIGKILL');
  });
  await until(() => /step1\.end/.test(read()) || child.exitCode !== null, 'step1.end or exit');
  expect(child.exitCode).toBe(null);
  await appendFile(file, `${event(2)}\n`);
  await until(() => /step2\.end/.test(read()) || child.exitCode !== null, 'step2.end or exit');
  expect(read()).toMatch(/step2\.end/);
  child.stdout.destroy();
  await appendFile(file, `${event(3)}\n`);
  expect(await exited).toBe(0);
});

test('a user on Linux who stops logs sees the tail helper exit too', async (t) => {
  const { root } = await runLog([event(1)]);
  const tail = await installFakeTail('gnu');
  const { child, read, exited } = followLogs(root, [], {
    args: ['--import', LOGS_PROC_PRELOAD],
    env: linuxLogsEnv({ PATH: `${tail.bin}:${process.env.PATH}` }),
  });
  let helper: number | undefined;
  t.onTestFinished(async () => {
    if (helper !== undefined && alive(helper)) {
      process.kill(helper, 'SIGKILL');
    }
    await child.kill('SIGKILL');
  });
  await until(() => /step1\.end/.test(read()) || child.exitCode !== null, 'step1.end or exit');
  expect(child.exitCode).toBe(null);
  helper = await waitForTail(child, tail.pids);
  child.kill('SIGINT');
  expect(await exited).toBe(0);
  await until(() => !alive(helper!), 'the tail helper to exit');
});

test('a user on Linux who kills logs sees the tail helper exit too', async (t) => {
  const { root } = await runLog([event(1)]);
  const tail = await installFakeTail('gnu');
  const { child, read, exited } = followLogs(root, [], {
    args: ['--import', LOGS_PROC_PRELOAD],
    env: linuxLogsEnv({ PATH: `${tail.bin}:${process.env.PATH}` }),
  });
  let helper: number | undefined;
  t.onTestFinished(async () => {
    if (helper !== undefined && alive(helper)) {
      process.kill(helper, 'SIGKILL');
    }
    await child.kill('SIGKILL');
  });
  await until(() => /step1\.end/.test(read()) || child.exitCode !== null, 'step1.end or exit');
  expect(child.exitCode).toBe(null);
  helper = await waitForTail(child, tail.pids);
  child.kill('SIGKILL');
  expect(await exited).toBe(null);
  await until(() => !alive(helper!), 'the tail helper to exit');
});

test('a user who runs logs in a repository with no run log sees an error and exit code 1', async () => {
  const root = await tempDir();
  await must('git', ['init', '-q'], { cwd: root });
  const error = await promisify(execFile)(process.execPath, [CLI, 'logs'], { cwd: root }).then(
    () => undefined,
    (failure: { code: number; stderr: string }) => failure,
  );
  expect(error?.code).toBe(1);
  expect(error?.stderr).toBe('no run log in .next-issue/runs\n');
});

async function inTerminal(command: string): Promise<string[]> {
  const dir = await tempDir();
  const script = join(dir, 'run.sh');
  await writeFile(script, command);
  return [
    '-c',
    process.platform === 'darwin'
      ? `cat | script -q /dev/null sh "${script}"`
      : `cat | script -qfc 'sh "${script}"' /dev/null`,
  ];
}

test('a user who runs logs in a terminal sees the last events that fit the screen, then new ones, until Ctrl-C', async (t) => {
  const { root, file } = await runLog(Array.from({ length: 10 }, (_, index) => event(index + 1)));
  const command = `stty rows 4 cols 300; trap : INT; "${process.execPath}" "${CLI}" logs; echo "exit=$?"`;
  const child = spawn('sh', await inTerminal(command), { cwd: root });
  t.onTestFinished(async () => {
    await child.kill('SIGKILL');
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  const read = () => output.replace(/\r/g, '');
  await until(() => /step10\.end/.test(read()), 'step10.end in the output');
  await appendFile(file, `${event(11)}\n`);
  await until(() => /step11\.end/.test(read()), 'step11.end in the output');
  child.stdin.write('\x03');
  await until(() => /exit=\d+/.test(read()), 'the exit line');
  const lines = read()
    .split('\n')
    .filter((line) => line.includes('step'));
  expect(lines.map((line) => /step\d+/.exec(line)![0])).toStrictEqual([
    'step8',
    'step9',
    'step10',
    'step11',
  ]);
  expect(read()).toMatch(/exit=0/);
});

test('a user who runs logs in a terminal sees every event of the new run log from its first when the worker restarts', async (t) => {
  const { root, file } = await runLog([event(1)]);
  const command = `stty rows 4 cols 300; trap : INT; "${process.execPath}" "${CLI}" logs; echo "exit=$?"`;
  const child = spawn('sh', await inTerminal(command), { cwd: root });
  t.onTestFinished(async () => {
    await child.kill('SIGKILL');
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  const read = () => output.replace(/\r/g, '');
  await until(() => /step1\.end/.test(read()), 'step1.end in the output');
  await restart(
    file,
    Array.from({ length: 10 }, (_, index) => event(index + 3)),
  );
  await until(() => /step12\.end/.test(read()), 'step12.end in the output');
  child.stdin.write('\x03');
  await until(() => /exit=\d+/.test(read()), 'the exit line');
  expect(
    read()
      .split('\n')
      .filter((line) => line.includes('step'))
      .map((line) => /step\d+/.exec(line)![0]),
  ).toStrictEqual(Array.from({ length: 12 }, (_, index) => `step${index + 1}`));
  expect(read()).toMatch(/exit=0/);
});

test('a user who runs --help sees the logs command', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [CLI, '--help']);
  expect(stdout).toMatch(/^ {2}logs {14}show the latest run log and follow it$/m);
});

test('a user who runs --help sees the status command', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [CLI, '--help']);
  expect(stdout).toMatch(
    /^ {2}status {12}show the going run, its worker, the issues that wait for a person and its running issues$/m,
  );
});

test('a user who runs --help does not see the internal serve command', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [CLI, '--help']);
  expect(stdout).not.toMatch(/serve/);
});

test('a user who runs --help is not told to run init again after an upgrade, since init replaces the cli, labels, remote and ignoredChecks they set with the defaults', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [CLI, '--help']);
  expect(stdout).not.toMatch(/^ {2}init .*again after an upgrade/m);
});

function cliFails(
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number } = {},
) {
  return promisify(execFile)(process.execPath, [CLI, ...args], options).then(
    () => undefined,
    (failure: { code: number; stdout: string; stderr: string }) => failure,
  );
}

test('a user who runs next-issue with no argument sees the usage on standard error, exit code 1 and no issue read', async (t) => {
  const root = await repository();
  const { env, called } = await oldGit(t, '2.50.0');
  const error = await cliFails([], { cwd: root, env });
  const { stdout: usage } = await promisify(execFile)(process.execPath, [CLI, '--help']);
  expect(error?.code).toBe(1);
  expect(error?.stdout).toBe('');
  expect(error?.stderr).toBe(usage);
  expect(await exists(called)).toBe(false);
});

test('a user who runs next-issue --watch on sees an error that says to use npx -y next-issue@latest start, exit code 1 and no issue read', async (t) => {
  const root = await repository();
  const { env, called } = await oldGit(t, '2.50.0');
  const error = await cliFails(['--watch', 'on'], { cwd: root, env });
  expect(error?.code).toBe(1);
  expect(error?.stderr ?? '').toMatch(
    /no command given: use `npx -y next-issue@latest start` to start a run, or see `npx -y next-issue@latest --help`/,
  );
  expect(await exists(called)).toBe(false);
});

test('a user who runs next-issue start --once sees an unknown argument error, exit code 1 and no issue read', async (t) => {
  const root = await repository();
  const { env, called } = await oldGit(t, '2.50.0');
  const error = await cliFails(['start', '--once'], { cwd: root, env });
  expect(error?.code).toBe(1);
  expect(error?.stderr ?? '').toMatch(/Unknown argument: `--once`/);
  expect(await exists(called)).toBe(false);
});

for (const args of [
  ['start', '--max', '1'],
  ['start', '--reset'],
  ['start', '--json'],
  ['start', '--verbose'],
  ['start', '--quiet'],
  ['logs', '--json'],
]) {
  test(`a user who runs next-issue ${args.join(' ')} sees an unknown argument error, exit code 1 and no issue read`, async (t) => {
    const root = await repository();
    const { env, called } = await oldGit(t, '2.50.0');
    const error = await cliFails(args, { cwd: root, env });
    expect(error?.code).toBe(1);
    expect(error?.stderr ?? '').toMatch(new RegExp(`Unknown argument: \`${args[1]}\``));
    expect(await exists(called)).toBe(false);
  });
}

test('a user who runs --version outside a repository sees the package version and exit code 0', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [CLI, '--version'], {
    cwd: await tempDir(),
  });
  expect(stdout).toBe(`${await packageVersion()}\n`);
});

test('a user who runs --version start sees the package version and exit code 0', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [CLI, '--version', 'start'], {
    cwd: await tempDir(),
  });
  expect(stdout).toBe(`${await packageVersion()}\n`);
});

test('a user who runs --help sees the --version flag', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [CLI, '--help']);
  expect(stdout).toMatch(/^ {2}--version {9}show the next-issue version$/m);
});

test('a user who runs --help sees none of the removed flags', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [CLI, '--help']);
  expect(stdout).not.toMatch(/--max|--reset|--json|--verbose|--quiet/);
});

test('a user who runs start --help sees the usage and exit code 0', async () => {
  const help = await promisify(execFile)(process.execPath, [CLI, '--help']);
  const startHelp = await promisify(execFile)(process.execPath, [CLI, 'start', '--help']);
  expect(startHelp.stdout).toBe(help.stdout);
});

test('a user who runs --help start sees the same usage as start --help and exit code 0', async () => {
  const startHelp = await promisify(execFile)(process.execPath, [CLI, 'start', '--help']);
  const helpStart = await promisify(execFile)(process.execPath, [CLI, '--help', 'start']);
  expect(helpStart.stdout).toBe(startHelp.stdout);
});

test('a user who runs --help sees the npx usage line first, start as a command with the on|off run flags, --cli pi|claude|codex and --hunt-severity high|medium|low under it, then the watch and hunt commands with --severity', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [CLI, '--help']);
  expect(stdout).toMatch(/^npx -y next-issue@latest <command> \[options\]\n/);
  expect(stdout).toMatch(
    /^ {2}start {13}.*\n {4}--watch on\|off {2}.*default on.*\n {4}--hunt on\|off {3}.*default off.*\n {4}--cli pi\|claude\|codex\n {20}.*pi, Claude Code or Codex CLI.*\n {4}--hunt-severity high\|medium\|low\n {20}.*huntSeverity.*\n {2}watch on\|off {6}.*\n {2}hunt on\|off \[--severity high\|medium\|low\]\n {20}.*\n {2}init /m,
  );
});

for (const args of [
  ['logs', '--watch', 'on'],
  ['stop', '--hunt', 'off'],
]) {
  test(`a user who runs ${args.join(' ')} sees an error that says the flag belongs to start and exit code 1`, async () => {
    const root = await repository();
    const error = await cliFails(args, { cwd: root });
    expect(error?.code).toBe(1);
    expect(error?.stderr ?? '').toMatch(
      new RegExp(`\`${args[0]}\` does not take \`${args[1]}\`: it belongs to \`start\``),
    );
  });
}

test('a user who runs serve --hunt on gets an error, exit code 1 and no worker', async () => {
  const root = await repository();
  await expect(
    promisify(execFile)(process.execPath, [CLI, 'serve', '--hunt', 'on'], { cwd: root }),
  ).rejects.toThrow(
    expect.toSatisfy((error: { code: number; stderr: string }) => {
      expect(error.code).toBe(1);
      expect(error.stderr).toMatch(/`serve` does not take `--hunt`/);
      return true;
    }),
  );
  expect(await exists(workerPaths(root).lockPath)).toBe(false);
});

async function oldGit(
  t: TestContext,
  version: string,
): Promise<{ env: NodeJS.ProcessEnv; called: string }> {
  const { stdout } = await promisify(execFile)('sh', ['-c', 'command -v git']);
  const bin = await tempDir();
  const called = join(bin, 'called');
  await writeFile(
    join(bin, 'git'),
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "git version ${version}"; exit 0; fi\nexec "${stdout.trim()}" "$@"\n`,
    { mode: 0o755 },
  );
  await installGh(t, bin, `#!/bin/sh\ntouch "${called}"\nexit 1\n`);
  return { env: { ...process.env }, called };
}

const OLD_GIT = /git 2\.39\.5 is too old: next-issue needs git 2\.40 or later/;

test('a user who starts a run in the worker on git 2.39 sees the run end with an error that names the git versions and no issue read', async (t) => {
  const root = await realpath(await repository());
  await must('git', ['remote', 'add', 'origin', 'git@github.com:acme/old.git'], {
    cwd: root,
  });
  await serveBase(root);
  const { env, called } = await oldGit(t, '2.39.5');
  await serveWorker(t, root, env);
  const client = await connect(t, workerPaths(root).socketPath);
  client.send({ type: 'start', root });
  const ended = await client.next(
    (value) => value.type === 'runs' && value.runs[root]?.error !== undefined,
  );
  expect((ended.type === 'runs' && ended.runs[root]?.error) || '').toMatch(OLD_GIT);
  expect(await exists(called)).toBe(false);
});
