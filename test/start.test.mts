import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { dirname, join } from 'node:path';
import { expect, type TestContext, test } from 'vitest';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { must } from '../src/shared/exec.mts';
import { AccountError } from '../src/worker/agents.mts';
import type { RunControls } from '../src/worker/run.mts';
import { type RunRepo, startWorker } from '../src/worker/serve.mts';
import { watchIssues } from '../src/worker/watch.mts';
import { packageVersion } from '../src/shared/version.mts';
import { type Connection, findWorker } from '../src/shared/worker-client.mts';
import { workerPaths } from '../src/shared/worker-paths.mts';
import { baseGh, idleGh } from './fake-gh.mts';
import { harness, ISSUE } from './harness.mts';
import { COMMANDS, repository, serveBase, sleep, until, writeConfig } from './helpers.mts';
import { answerQueue, queued, queueLines } from './queue.mts';
import { pendingIssues } from '../src/worker/pending.mts';
import { tempDir } from './temp-dir.mts';
import { type Client, connect, fakeRuns } from './worker-harness.mts';
import { stopDaemon, stopWorker } from './worker-process.mts';

const CLI = fileURLToPath(new URL('../src/cli.mts', import.meta.url));

const ORIGIN = 'git@github.com:acme/start.git';

const SKILLS = fileURLToPath(new URL('../skills/', import.meta.url));
const OWNERSHIP_MARKER = '.next-issue-skill';

process.env.HOME = await tempDir();
await baseGh();

type Started = {
  child: ChildProcess;
  stdout: () => string;
  stderr: () => string;
  exited: Promise<number | null>;
};

function startCommand(
  t: TestContext,
  root: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
): Started {
  return cliCommand(t, root, ['start', ...args], env);
}

function cliCommand(
  t: TestContext,
  root: string,
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  prefix: string[] = [CLI],
): Started {
  const child = spawn(process.execPath, [...prefix, ...argv], { cwd: root, env });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const exited = new Promise<number | null>((resolve) => child.on('exit', resolve));
  t.onTestFinished(async () => {
    await child.kill('SIGKILL');
  });
  return { child, stdout: () => stdout, stderr: () => stderr, exited };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function expectNoWorkerLeft(t: TestContext, root: string): void {
  t.onTestFinished(async () => {
    await stopWorker(root);
    await stopDaemon();
    const { socketPath, lockPath, logPath } = workerPaths(root);
    const pids = existsSync(logPath)
      ? [...readFileSync(logPath, 'utf8').matchAll(/ worker\.start .* pid=(\d+)/g)]
          .map((match) => Number(match[1]))
          .filter(alive)
      : [];
    expect(pids, 'live workers left by the test').toStrictEqual([]);
    expect(existsSync(socketPath), 'worker socket left by the test').toBe(false);
    expect(existsSync(lockPath), 'worker lock left by the test').toBe(false);
  });
}

async function fakeWorker(
  t: TestContext,
  root: string,
  runRepo: RunRepo,
  version?: string,
  options: Pick<Parameters<typeof startWorker>[0], 'registry' | 'successorLaunch'> = {},
) {
  const { logPath: _logPath, ...paths } = workerPaths(root);
  const worker = (await startWorker({
    root,
    ...paths,
    version: version ?? (await packageVersion()),
    runRepo,
    ...options,
  }))!;
  expect(worker).toBeTruthy();
  t.onTestFinished(async () => {
    await worker.close();
  });
  return worker;
}

function withoutSetupNotes(text: string): string {
  return text
    .replace(/^added .* to .*\/info\/exclude\n/gm, '')
    .replace(/^wrote .*\/\.(claude|agents)\/skills\/.*\n/gm, '');
}

const STARTED =
  'the run started in the worker; follow it with `npx -y next-issue@latest logs` and stop it with `npx -y next-issue@latest stop`\n';

test('a user who runs start sees one line that the run started naming logs and stop, nothing on stdout, exit code 0 and the run keep going in the worker', async (t) => {
  const root = await repository(ORIGIN);
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const observer = await connect(t, workerPaths(root).socketPath);
  const started = startCommand(t, root, []);
  expect(await started.exited, started.stderr()).toBe(0);
  expect(withoutSetupNotes(started.stderr())).toBe(STARTED);
  expect(started.stdout()).toBe('');
  fake.controls().output?.('after start\n');
  await observer.next((value) => value.type === 'output' && value.text === 'after start\n');
  expect(fake.calls.length).toBe(1);
  expect(fake.controls().interrupts.afterIssue()).toBe(false);
  fake.finish();
});

async function racingStarts(t: TestContext, root: string, first: string[], second: string[]) {
  const fake = fakeRuns();
  const { socketPath, lockPath } = workerPaths(root);
  const workerSocket = join(dirname(socketPath), 'raced.sock');
  const worker = (await startWorker({
    root,
    socketPath: workerSocket,
    lockPath,
    version: await packageVersion(),
    runRepo: fake.runRepo,
  }))!;
  expect(worker).toBeTruthy();
  t.onTestFinished(async () => {
    await worker.close();
  });
  const server = new WebSocketServer({ server: createServer().listen(socketPath) });
  t.onTestFinished(async () => {
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  });
  t.onTestFinished(async () => {
    await server.options.server?.close();
  });
  const held: { id: string; upstream: WebSocket; forward: () => void }[] = [];
  let firstHeld: () => void = () => undefined;
  const heldOne = new Promise<void>((resolve) => (firstHeld = resolve));
  server.on('connection', (socket) => {
    const upstream = new WebSocket('ws://localhost/', {
      createConnection: () => createConnection(workerSocket),
    });
    const opened = new Promise((resolve) => upstream.once('open', resolve));
    upstream.on('message', (data) => socket.send(String(data)));
    socket.on('close', () => upstream.close());
    socket.on('message', async (data) => {
      const text = String(data);
      await opened;
      const value = JSON.parse(text);
      if (value.type !== 'start') {
        upstream.send(text);
        return;
      }
      held.push({ id: value.id, upstream, forward: () => upstream.send(text) });
      if (held.length === 1) {
        firstHeld();
        return;
      }
      held[0]!.upstream.on('message', (answer) => {
        if (JSON.parse(String(answer)).id === held[0]!.id) {
          held[1]!.forward();
        }
      });
      held[0]!.forward();
    });
  });
  const firstStart = startCommand(t, root, first);
  await heldOne;
  const secondStart = startCommand(t, root, second);
  return { fake, firstStart, secondStart };
}

test('two users who run start in one repository at the same time see the run start for the first one, the status of that going run for the other one, exit code 0 for both and one run', async (t) => {
  const root = await repository(ORIGIN);
  const { fake, firstStart, secondStart } = await racingStarts(t, root, [], []);
  expect(await firstStart.exited, firstStart.stderr()).toBe(0);
  expect(await secondStart.exited, secondStart.stderr()).toBe(0);
  expect(withoutSetupNotes(firstStart.stderr())).toBe(STARTED);
  expect(withoutSetupNotes(secondStart.stderr())).toBe(
    await statusLines(await packageVersion(), 'on', 'off'),
  );
  expect(fake.calls.length).toBe(1);
  fake.finish();
});

test('a user who runs start --cli pi at the same time as another start sees that the run has not read its CLI and exit code 1, not that the run started', async (t) => {
  const root = await repository(ORIGIN);
  const { fake, firstStart, secondStart } = await racingStarts(t, root, [], ['--cli', 'pi']);
  expect(await firstStart.exited, firstStart.stderr()).toBe(0);
  expect(await secondStart.exited, secondStart.stderr()).toBe(1);
  expect(secondStart.stderr()).toMatch(/the run has not read its CLI yet, try again soon/);
  expect(secondStart.stderr()).not.toMatch(/the run started/);
  expect(fake.calls.length).toBe(1);
  fake.finish();
});

test('a user whose config has no commands runs start and gets exit code 1, an error that names each of the five commands and no run', async (t) => {
  const root = await repository(ORIGIN);
  await writeConfig(root, { commands: undefined });
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const started = startCommand(t, root, []);
  expect(await started.exited).toBe(1);
  expect(started.stderr()).toMatch(
    /\.next-issue\/config\.json lacks the commands setup, format, typecheck, lint and testChanged\./,
  );
  expect(fake.calls.length).toBe(0);
});

test('a user whose commands lack lint and testChanged runs start and gets exit code 1, an error that names both and no run', async (t) => {
  const root = await repository(ORIGIN);
  await writeConfig(root, { commands: { setup: 'true', format: 'true', typecheck: 'true' } });
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const started = startCommand(t, root, []);
  expect(await started.exited).toBe(1);
  expect(started.stderr()).toMatch(/lacks the commands lint and testChanged\./);
  expect(fake.calls.length).toBe(0);
});

test(
  'a user whose config still holds commands.test runs start and gets exit code 1, an error that names test as an unknown command and no run',
  { timeout: 30_000 },
  async (t) => {
    const root = await repository(ORIGIN);
    await writeConfig(root, { commands: { ...COMMANDS, test: 'true' } });
    const fake = fakeRuns();
    await fakeWorker(t, root, fake.runRepo);
    const started = startCommand(t, root, []);
    expect(await started.exited).toBe(1);
    expect(started.stderr()).toMatch(/unknown command: test$/m);
    expect(fake.calls.length).toBe(0);
  },
);

async function assertShipped(folder: string, name: string): Promise<void> {
  const files = await readdir(join(SKILLS, name));
  expect((await readdir(folder)).sort()).toStrictEqual(files.sort());
  for (const file of files) {
    expect(await readFile(join(folder, file), 'utf8')).toBe(
      await readFile(join(SKILLS, name, file), 'utf8'),
    );
  }
}

async function startWithSkills(t: TestContext, root: string, home: string): Promise<string> {
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const started = startCommand(t, root, [], { ...process.env, HOME: home });
  expect(await started.exited, started.stderr()).toBe(0);
  fake.finish();
  return started.stderr();
}

const OUTDATED_ANSWER =
  '---\nname: answer-hand-over\ndescription: Answer a next-issue hand-over.\n---\n\nold\n';

test('a user without Python who runs start reaches the worker, gets the shipped skill and sees updated with its folder', async (t) => {
  const root = await repository(ORIGIN);
  const home = await tempDir();
  const bin = await tempDir();
  await symlink((await must('sh', ['-c', 'command -v git'])).trim(), join(bin, 'git'));
  const project = join(root, '.agents', 'skills', 'answer-hand-over');
  await cp(join(SKILLS, 'answer-hand-over'), project, { recursive: true });
  await writeFile(join(project, 'SKILL.md'), OUTDATED_ANSWER);
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const started = startCommand(t, root, [], { ...process.env, HOME: home, PATH: bin });
  expect(await started.exited, started.stderr()).toBe(0);
  expect(fake.calls.length).toBe(1);
  fake.finish();
  await assertShipped(project, 'answer-hand-over');
  expect(started.stderr()).toMatch(new RegExp(`^updated ${project}$`, 'm'));
  expect(await readdir(join(root, '.agents'))).toStrictEqual(['skills']);
});

for (const [outdated, sibling] of [
  ['.claude', '.agents'],
  ['.agents', '.claude'],
]) {
  test(`a user with an outdated copy of answer-hand-over in ${outdated}/skills who runs start gets it replaced with the shipped skill, sees updated with its folder and gets the skill written to ${sibling}/skills`, async (t) => {
    const root = await repository(ORIGIN);
    const home = await tempDir();
    const project = join(root, outdated, 'skills', 'answer-hand-over');
    await cp(join(SKILLS, 'answer-hand-over'), project, { recursive: true });
    await writeFile(join(project, 'SKILL.md'), OUTDATED_ANSWER);
    const stderr = await startWithSkills(t, root, home);
    await assertShipped(project, 'answer-hand-over');
    expect(stderr).toMatch(new RegExp(`^updated ${project}$`, 'm'));
    const projectSibling = join(root, sibling, 'skills', 'answer-hand-over');
    await assertShipped(projectSibling, 'answer-hand-over');
    expect(stderr).toMatch(new RegExp(`^wrote ${projectSibling}$`, 'm'));
    expect(await readdir(home)).toStrictEqual([]);
  });
}

test('a user with an outdated next-issue copy of set-up-repository who runs start gets it replaced with the shipped skill and sees updated with its folder', async (t) => {
  const root = await repository(ORIGIN);
  const home = await tempDir();
  const project = join(root, '.claude', 'skills', 'set-up-repository');
  await mkdir(project, { recursive: true });
  await writeFile(join(project, OWNERSHIP_MARKER), 'next-issue\n');
  await writeFile(join(project, 'SKILL.md'), 'outdated');
  const stderr = await startWithSkills(t, root, home);
  await assertShipped(project, 'set-up-repository');
  expect(stderr).toMatch(new RegExp(`^updated ${project}$`, 'm'));
});

test('a user with an unmodified shipped copy from before the ownership marker who runs start gets it replaced with the shipped skill and sees updated with its folder', async (t) => {
  const root = await repository(ORIGIN);
  const home = await tempDir();
  const project = join(root, '.agents', 'skills', 'answer-hand-over');
  await cp(join(SKILLS, 'answer-hand-over'), project, { recursive: true });
  await rm(join(project, OWNERSHIP_MARKER), { force: true });
  const stderr = await startWithSkills(t, root, home);
  await assertShipped(project, 'answer-hand-over');
  expect(stderr).toMatch(new RegExp(`^updated ${project}$`, 'm'));
});

test('a user with next-issue copies of the skills in ~/.claude/skills and ~/.agents/skills, one from before the ownership marker, who runs start gets each copy removed, sees removed with its folder, keeps their other skills and gets the skills in the main worktree', async (t) => {
  const root = await repository(ORIGIN);
  const home = await tempDir();
  const removed: string[] = [];
  for (const parent of ['.claude', '.agents']) {
    for (const name of ['create-issue', 'answer-hand-over', 'set-up-repository']) {
      const folder = join(home, parent, 'skills', name);
      await cp(join(SKILLS, name), folder, { recursive: true });
      removed.push(folder);
    }
  }
  await rm(join(home, '.claude', 'skills', 'answer-hand-over', OWNERSHIP_MARKER));
  await mkdir(join(home, '.agents', 'skills', 'mine'));
  await writeFile(join(home, '.agents', 'skills', 'mine', 'SKILL.md'), 'mine');
  const stderr = await startWithSkills(t, root, home);
  for (const folder of removed) {
    expect(stderr).toMatch(new RegExp(`^removed ${folder}$`, 'm'));
  }
  expect(await readdir(join(home, '.claude', 'skills'))).toStrictEqual([]);
  expect(await readdir(join(home, '.agents', 'skills'))).toStrictEqual(['mine']);
  for (const parent of ['.claude', '.agents']) {
    for (const name of ['create-issue', 'answer-hand-over', 'set-up-repository']) {
      await assertShipped(join(root, parent, 'skills', name), name);
    }
  }
});

test('a user with a Finder .DS_Store in a user-wide next-issue skill copy who runs start gets it removed and sees removed with its folder', async (t) => {
  const root = await repository(ORIGIN);
  const home = await tempDir();
  const folder = join(home, '.agents', 'skills', 'create-issue');
  await cp(join(SKILLS, 'create-issue'), folder, { recursive: true });
  await writeFile(join(folder, '.DS_Store'), 'finder');
  const stderr = await startWithSkills(t, root, home);
  expect(stderr).toMatch(new RegExp(`^removed ${folder}$`, 'm'));
  expect(await readdir(join(home, '.agents', 'skills'))).toStrictEqual([]);
});

test('a user who runs start keeps their customised user-wide skill', async (t) => {
  const root = await repository(ORIGIN);
  const home = await tempDir();
  const folder = join(home, '.agents', 'skills', 'create-issue');
  await cp(join(SKILLS, 'create-issue'), folder, { recursive: true });
  const skill = join(folder, 'SKILL.md');
  const customised = `${await readFile(skill, 'utf8')}\nFollow our team's issue checklist.\n`;
  await writeFile(skill, customised);

  await startWithSkills(t, root, home);
  expect(await readFile(skill, 'utf8')).toBe(customised);
});

test('a user with neither copy of a skill who runs start gets it installed in .claude/skills and .agents/skills of the main worktree and sees wrote with each folder', async (t) => {
  const root = await repository(ORIGIN);
  const home = await tempDir();
  const stderr = await startWithSkills(t, root, home);
  for (const name of ['create-issue', 'answer-hand-over', 'set-up-repository']) {
    for (const parent of ['.claude', '.agents']) {
      const folder = join(root, parent, 'skills', name);
      await assertShipped(folder, name);
      expect(stderr).toMatch(new RegExp(`^wrote ${folder}$`, 'm'));
    }
  }
  expect(await readdir(home)).toStrictEqual([]);
  const status = await must('git', ['status', '--porcelain', '--untracked-files=all'], {
    cwd: root,
  });
  expect(status).not.toMatch(/skills/);
});

for (const [own, sibling] of [
  ['.claude', '.agents'],
  ['.agents', '.claude'],
]) {
  test(`a user with their own create-issue skill in ~/${own}/skills who runs start keeps it unchanged, sees kept with its folder, gets no copy in ~/${sibling}/skills and gets the skills in the main worktree`, async (t) => {
    const root = await repository(ORIGIN);
    const home = await tempDir();
    const user = join(home, own, 'skills', 'create-issue');
    const mine = '---\nname: create-issue\ndescription: File a Jira issue.\n---\n\nmine\n';
    await mkdir(user, { recursive: true });
    await writeFile(join(user, 'SKILL.md'), mine);
    const stderr = await startWithSkills(t, root, home);
    expect(await readdir(user)).toStrictEqual(['SKILL.md']);
    expect(await readFile(join(user, 'SKILL.md'), 'utf8')).toBe(mine);
    expect(stderr).toMatch(
      new RegExp(`^kept ${user}: edited or not a known next-issue copy$`, 'm'),
    );
    expect(stderr).not.toMatch(/^(updated|removed) /m);
    expect(await readdir(home)).toStrictEqual([own]);
    for (const folder of [own, sibling]) {
      await assertShipped(join(root, folder, 'skills', 'create-issue'), 'create-issue');
    }
  });
}

for (const scope of ['user', 'project']) {
  test(`a user with custom create-issue and answer-hand-over skills whose descriptions mention next-issue who runs start keeps their content and extra files in both folders of the ${scope} scope and sees kept with each folder`, async (t) => {
    const root = await repository(ORIGIN);
    const home = await tempDir();
    const base = scope === 'user' ? home : root;
    const skills = new Map<string, string>();
    for (const name of ['create-issue', 'answer-hand-over', 'set-up-repository']) {
      for (const parent of ['.claude', '.agents']) {
        const folder = join(base, parent, 'skills', name);
        const skill = `---\nname: ${name}\ndescription: A custom ${name} skill that works with next-issue.\n---\n\n# Custom ${name}\n`;
        await mkdir(folder, { recursive: true });
        await writeFile(join(folder, 'SKILL.md'), skill);
        await writeFile(join(folder, 'team.md'), 'team notes\n');
        skills.set(folder, skill);
      }
    }
    const stderr = await startWithSkills(t, root, home);
    for (const [folder, skill] of skills) {
      expect((await readdir(folder)).sort()).toStrictEqual(['SKILL.md', 'team.md']);
      expect(await readFile(join(folder, 'SKILL.md'), 'utf8')).toBe(skill);
      expect(await readFile(join(folder, 'team.md'), 'utf8')).toBe('team notes\n');
      const reason =
        scope === 'user' ? 'edited or not a known next-issue copy' : 'not a next-issue skill';
      expect(stderr).toMatch(new RegExp(`^kept ${folder}: ${reason}$`, 'm'));
    }
    expect(stderr).not.toMatch(/^updated /m);
  });
}

const TERMINAL_STDIN = '--import=data:text/javascript,process.stdin.isTTY=true';

async function trackingSkills(
  parent = '.claude',
): Promise<{ root: string; origin: string; project: string }> {
  const origin = await tempDir();
  await must('git', ['init', '-q', '--bare', '--initial-branch', 'main'], { cwd: origin });
  const root = await repository(ORIGIN);
  await serveBase(root, origin);
  for (const [key, value] of [
    ['user.name', 't'],
    ['user.email', 't@t'],
  ]) {
    await must('git', ['config', key, value], { cwd: root });
  }
  const project = join(root, parent, 'skills', 'answer-hand-over');
  await cp(join(SKILLS, 'answer-hand-over'), project, { recursive: true });
  await writeFile(join(project, 'SKILL.md'), OUTDATED_ANSWER);
  await writeFile(join(root, 'notes.md'), 'first\n');
  await must('git', ['add', '.'], { cwd: root });
  await must('git', ['commit', '-q', '-m', 'first'], { cwd: root });
  await must('git', ['push', '-q', 'origin', 'HEAD:main'], { cwd: root });
  await writeFile(join(root, 'notes.md'), 'staged\n');
  await must('git', ['add', 'notes.md'], { cwd: root });
  return { root, origin, project };
}

function startInTerminal(t: TestContext, root: string, answer: string, home: string): Started {
  const started = cliCommand(
    t,
    root,
    [TERMINAL_STDIN, CLI, 'start'],
    { ...process.env, HOME: home },
    [],
  );
  started.child.stdin?.end(answer);
  return started;
}

async function gitState(root: string): Promise<string[]> {
  return Promise.all(
    [
      ['rev-parse', 'HEAD'],
      ['diff', '--cached', '--name-status'],
      ['ls-files', '--', '.claude/skills'],
      ['status', '--porcelain', '--untracked-files=all'],
    ].map((args) => must('git', args, { cwd: root })),
  );
}

test('a user on the base with an unpushed commit who runs start in a terminal in a repository that tracks a next-issue skill and answers yes gets no commit and no push, the skill folders unstaged with the other staged file still staged, the skill on disk with the shipped content and the run started', async (t) => {
  const { root, origin, project } = await trackingSkills();
  await writeFile(join(root, 'work.md'), 'unpushed\n');
  await must('git', ['add', 'work.md'], { cwd: root });
  await must('git', ['commit', '-q', '-m', 'unpushed', '--', 'work.md'], { cwd: root });
  const head = await must('git', ['rev-parse', 'HEAD'], { cwd: root });
  const pushed = await must('git', ['rev-parse', 'HEAD'], { cwd: origin });
  const home = await tempDir();
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const started = startInTerminal(t, root, 'y\n', home);
  expect(await started.exited, started.stderr()).toBe(0);
  fake.finish();
  expect(started.stderr()).toMatch(/commit and push the removal/);
  expect(fake.calls.length).toBe(1);
  expect(await must('git', ['rev-parse', 'HEAD'], { cwd: root })).toBe(head);
  expect(await must('git', ['rev-parse', 'HEAD'], { cwd: origin })).toBe(pushed);
  expect(await must('git', ['ls-files', '--', '.claude/skills'], { cwd: root })).toBe('');
  await assertShipped(project, 'answer-hand-over');
  const staged = await must('git', ['diff', '--cached', '--name-status'], { cwd: root });
  expect(staged.split('\n').sort()).toStrictEqual(
    [
      'M\tnotes.md',
      ...(await readdir(join(SKILLS, 'answer-hand-over'))).map(
        (file) => `D\t.claude/skills/answer-hand-over/${file}`,
      ),
    ].sort(),
  );
});

test('a user who runs start in a terminal in a repository that tracks a next-issue skill and answers no sees exit code 1, no commit, and the index and the skill folder as they were', async (t) => {
  const { root, project } = await trackingSkills();
  const home = await tempDir();
  const before = await gitState(root);
  const skill = await readFile(join(project, 'SKILL.md'), 'utf8');
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const started = startInTerminal(t, root, 'n\n', home);
  expect(await started.exited, started.stderr()).toBe(1);
  expect(fake.calls.length).toBe(0);
  expect(await gitState(root)).toStrictEqual(before);
  expect(await readFile(join(project, 'SKILL.md'), 'utf8')).toBe(skill);
});

test('a user who runs start in a terminal in a repository that tracks a next-issue skill and closes stdin at the question sees exit code 1, an error that says no answer came, no run, and the index and the skill folder as they were', async (t) => {
  const { root, project } = await trackingSkills();
  const home = await tempDir();
  const before = await gitState(root);
  const skill = await readFile(join(project, 'SKILL.md'), 'utf8');
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const started = startInTerminal(t, root, '', home);
  expect(await started.exited, started.stderr()).toBe(1);
  expect(started.stderr()).toMatch(/stdin closed before an answer/);
  expect(fake.calls.length).toBe(0);
  expect(await gitState(root)).toStrictEqual(before);
  expect(await readFile(join(project, 'SKILL.md'), 'utf8')).toBe(skill);
});

test('a user who runs start with no terminal in a repository that tracks a next-issue skill sees exit code 1, the command to untrack the skill folders and no commit or push command, and nothing changed', async (t) => {
  const { root, project } = await trackingSkills();
  const home = await tempDir();
  const before = await gitState(root);
  const skill = await readFile(join(project, 'SKILL.md'), 'utf8');
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const started = startCommand(t, root, [], { ...process.env, HOME: home });
  expect(await started.exited, started.stderr()).toBe(1);
  expect(fake.calls.length).toBe(0);
  expect(started.stderr()).toMatch(/`git rm -r --cached -- \.claude\/skills\/answer-hand-over\/`/);
  expect(started.stderr()).not.toMatch(/git commit|git push/);
  expect(await gitState(root)).toStrictEqual(before);
  expect(await readFile(join(project, 'SKILL.md'), 'utf8')).toBe(skill);
});

test('a user who runs start in a terminal in a repository that tracks a next-issue skill in .agents/skills and answers yes is asked to untrack .agents/skills/answer-hand-over/, gets it untracked and the run started', async (t) => {
  const { root } = await trackingSkills('.agents');
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const started = startInTerminal(t, root, 'y\n', await tempDir());
  expect(await started.exited, started.stderr()).toBe(0);
  fake.finish();
  expect(fake.calls.length).toBe(1);
  expect(started.stderr()).toMatch(
    /git tracks the next-issue skills in \.agents\/skills\/answer-hand-over\/\. Untrack them\?/,
  );
  expect(await must('git', ['ls-files', '--', '.agents/skills'], { cwd: root })).toBe('');
});

test('a user who staged a next-issue skill that no commit holds who runs start in a terminal and answers yes gets the skill unstaged, no new commit, the other staged file still staged and the run started', async (t) => {
  const { root, origin } = await trackingSkills();
  await must('git', ['rm', '-r', '-q', '--cached', '--', '.claude/skills'], { cwd: root });
  await must('git', ['commit', '-q', '-m', 'second'], { cwd: root });
  await must('git', ['push', '-q', 'origin', 'HEAD:main'], { cwd: root });
  await writeFile(join(root, 'notes.md'), 'staged again\n');
  await must('git', ['add', '.claude/skills', 'notes.md'], { cwd: root });
  const head = await must('git', ['rev-parse', 'HEAD'], { cwd: root });
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const started = startInTerminal(t, root, 'y\n', await tempDir());
  expect(await started.exited, started.stderr()).toBe(0);
  fake.finish();
  expect(fake.calls.length).toBe(1);
  expect(await must('git', ['rev-parse', 'HEAD'], { cwd: root })).toBe(head);
  expect(await must('git', ['rev-parse', 'HEAD'], { cwd: origin })).toBe(head);
  expect(await must('git', ['ls-files', '--', '.claude/skills'], { cwd: root })).toBe('');
  expect(await must('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: root })).toBe(
    'M  notes.md',
  );
});

test('a user who staged a next-issue skill in a repository with no commit who runs start in a terminal and answers yes gets the skill unstaged, still no commit, the other staged file still staged and the run started', async (t) => {
  const root = await repository(ORIGIN);
  const project = join(root, '.claude', 'skills', 'answer-hand-over');
  await cp(join(SKILLS, 'answer-hand-over'), project, { recursive: true });
  await writeFile(join(root, 'notes.md'), 'staged\n');
  await must('git', ['add', '.claude/skills', 'notes.md'], { cwd: root });
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const started = startInTerminal(t, root, 'y\n', await tempDir());
  expect(await started.exited, started.stderr()).toBe(0);
  fake.finish();
  expect(fake.calls.length).toBe(1);
  expect(started.stderr()).toMatch(/ untracked \.claude\/skills\/answer-hand-over\/$/m);
  await expect(
    must('git', ['rev-parse', '--verify', '-q', 'HEAD'], { cwd: root }),
  ).rejects.toThrow();
  expect(await must('git', ['ls-files', '--', '.claude/skills'], { cwd: root })).toBe('');
  expect(await must('git', ['diff', '--cached', '--name-only'], { cwd: root })).toBe('notes.md');
});

async function trackingOwnSkill(): Promise<{ root: string; folder: string; own: string }> {
  const { root } = await trackingSkills();
  await must('git', ['rm', '-r', '-q', '--', '.claude/skills'], { cwd: root });
  const folder = join(root, '.claude', 'skills', 'create-issue');
  const own = '---\nname: create-issue\ndescription: File a Jira issue.\n---\n\nmine\n';
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'SKILL.md'), own);
  await must('git', ['add', '-f', '.claude/skills'], { cwd: root });
  await must('git', ['commit', '-q', '-m', 'own skill'], { cwd: root });
  return { root, folder, own };
}

for (const terminal of [true, false]) {
  test(`a user whose repository tracks their own create-issue skill who runs start ${terminal ? 'in a terminal' : 'with no terminal'} sees no question, kept with its folder, the skill still tracked and unchanged, no commit and the run started`, async (t) => {
    const { root, folder, own } = await trackingOwnSkill();
    const head = await must('git', ['rev-parse', 'HEAD'], { cwd: root });
    const home = await tempDir();
    const fake = fakeRuns();
    await fakeWorker(t, root, fake.runRepo);
    const started = terminal
      ? startInTerminal(t, root, 'y\n', home)
      : startCommand(t, root, [], { ...process.env, HOME: home });
    expect(await started.exited, started.stderr()).toBe(0);
    fake.finish();
    expect(fake.calls.length).toBe(1);
    expect(started.stderr()).not.toMatch(/untrack/);
    expect(started.stderr()).toMatch(new RegExp(`^kept ${folder}: not a next-issue skill$`, 'm'));
    expect(await must('git', ['rev-parse', 'HEAD'], { cwd: root })).toBe(head);
    expect(await must('git', ['ls-files', '--', '.claude/skills'], { cwd: root })).toBe(
      '.claude/skills/create-issue/SKILL.md',
    );
    expect(await readFile(join(folder, 'SKILL.md'), 'utf8')).toBe(own);
  });
}

test('a user whose repository tracks their own answer-hand-over skill whose description mentions next-issue who runs start in a terminal sees no question, kept with its folder, the skill still tracked and unchanged, no commit and the run started', async (t) => {
  const { root } = await trackingSkills();
  await must('git', ['rm', '-r', '-q', '--', '.claude/skills'], { cwd: root });
  const folder = join(root, '.claude', 'skills', 'answer-hand-over');
  const own =
    '---\nname: answer-hand-over\ndescription: My own hand-over skill that works with next-issue.\n---\n\n# Mine\n';
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'SKILL.md'), own);
  await writeFile(join(folder, 'team.md'), 'team notes\n');
  await must('git', ['add', '-f', '.claude/skills'], { cwd: root });
  await must('git', ['commit', '-q', '-m', 'own skill'], { cwd: root });
  const head = await must('git', ['rev-parse', 'HEAD'], { cwd: root });
  const home = await tempDir();
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const started = startInTerminal(t, root, 'y\n', home);
  expect(await started.exited, started.stderr()).toBe(0);
  fake.finish();
  expect(fake.calls.length).toBe(1);
  expect(started.stderr()).not.toMatch(/untrack/);
  expect(started.stderr()).toMatch(new RegExp(`^kept ${folder}: not a next-issue skill$`, 'm'));
  expect(await must('git', ['rev-parse', 'HEAD'], { cwd: root })).toBe(head);
  expect(await must('git', ['ls-files', '--', '.claude/skills'], { cwd: root })).toBe(
    '.claude/skills/answer-hand-over/SKILL.md\n.claude/skills/answer-hand-over/team.md',
  );
  expect(await readFile(join(folder, 'SKILL.md'), 'utf8')).toBe(own);
  expect(await readFile(join(folder, 'team.md'), 'utf8')).toBe('team notes\n');
});

test('a user who runs start in a terminal in a repository that tracks no next-issue skill sees no question and the run started', async (t) => {
  const root = await repository(ORIGIN);
  const home = await tempDir();
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const started = startInTerminal(t, root, '', home);
  expect(await started.exited, started.stderr()).toBe(0);
  fake.finish();
  expect(started.stderr()).not.toMatch(/untrack/);
  expect(fake.calls.length).toBe(1);
});

async function shippedInEveryFolder(root: string): Promise<string[]> {
  const folders = [];
  for (const parent of ['.claude', '.agents']) {
    for (const name of ['create-issue', 'answer-hand-over', 'set-up-repository']) {
      const folder = join(root, parent, 'skills', name);
      await cp(join(SKILLS, name), folder, { recursive: true });
      folders.push(folder);
    }
  }
  return folders;
}

test('a user whose copies of the skills match the shipped ones who runs start keeps them as they are and sees nothing about them', async (t) => {
  const root = await repository(ORIGIN);
  const home = await tempDir();
  const folders = await shippedInEveryFolder(root);
  const before = await Promise.all(folders.map(async (folder) => (await stat(folder)).ino));
  const stderr = await startWithSkills(t, root, home);
  const after = await Promise.all(folders.map(async (folder) => (await stat(folder)).ino));
  expect(after).toStrictEqual(before);
  expect(withoutSetupNotes(stderr)).not.toMatch(/skills\//);
});

test('a user whose next-issue skill copies match the shipped ones apart from a Finder .DS_Store who runs start keeps them as they are and sees nothing about them', async (t) => {
  const root = await repository(ORIGIN);
  const home = await tempDir();
  const folders = await shippedInEveryFolder(root);
  for (const folder of folders) {
    await writeFile(join(folder, '.DS_Store'), 'finder');
  }
  const before = await Promise.all(folders.map(async (folder) => (await stat(folder)).ino));
  const stderr = await startWithSkills(t, root, home);
  const after = await Promise.all(folders.map(async (folder) => (await stat(folder)).ino));
  expect(after).toStrictEqual(before);
  expect(withoutSetupNotes(stderr)).not.toMatch(/skills\//);
});

test('a user who runs start with no flags sees start exit with 0 and the run wait for new issues in the worker after a pass instead of ending', async (t) => {
  const root = await repository(ORIGIN);
  expectNoWorkerLeft(t, root);
  const started = startCommand(t, root, [], await idleGh(t));
  expect(await started.exited, started.stderr()).toBe(0);
  const log = workerPaths(root).logPath;
  await until(() => / watch\.wait /.test(readFileSync(log, 'utf8')), 'the wait after the pass');
});

test('a user who runs start with --hunt on and --watch off sees an error that hunting needs watching and exit code 1', async (t) => {
  const root = await repository(ORIGIN);
  const started = startCommand(t, root, ['--hunt', 'on', '--watch', 'off']);
  expect(await started.exited).toBe(1);
  expect(started.stderr()).toMatch(
    /hunting needs watching: `--hunt on` does not go with `--watch off`/,
  );
});

test('a user who runs start with --watch and no value or another value sees an error and exit code 1', async (t) => {
  const root = await repository(ORIGIN);
  for (const args of [['--watch'], ['--watch', 'yes']]) {
    const started = startCommand(t, root, args);
    expect(await started.exited).toBe(1);
    expect(started.stderr()).toMatch(/`--watch` takes `on` or `off`/);
  }
});

test('a user who runs watch or hunt with a run going sees the run switch, the new setting printed and exit code 0', async (t) => {
  const root = await repository(ORIGIN);
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const other = await connect(t, workerPaths(root).socketPath);
  other.send({ type: 'start', root });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'running');
  for (const [argv, printed, watching, hunting] of [
    [['hunt', 'on'], 'watching on, hunting on\n', true, true],
    [['watch', 'off'], 'watching off, hunting off\n', false, false],
    [['watch', 'on'], 'watching on, hunting off\n', true, false],
    [['hunt', 'off'], 'watching on, hunting off\n', true, false],
  ] as const) {
    const switched = cliCommand(t, root, [...argv]);
    expect(await switched.exited, switched.stderr()).toBe(0);
    expect(switched.stdout()).toBe(printed);
    expect(fake.controls().watching?.on()).toBe(watching);
    expect(fake.controls().hunting?.on()).toBe(hunting);
  }
  fake.finish();
});

test('a user who runs watch on or hunt on while the run is stopping sees the run is stopping and exit code 1, even when a step broadcast comes before the refusal', async (t) => {
  const root = await repository(ORIGIN);
  const { socketPath } = workerPaths(root);
  await mkdir(dirname(socketPath), { recursive: true });
  const progress = { status: 'stopping', watching: true, hunting: true, issues: [] };
  const server = new WebSocketServer({ server: createServer().listen(socketPath) });
  t.onTestFinished(async () => {
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  });
  t.onTestFinished(async () => {
    await server.options.server?.close();
  });
  const version = await packageVersion();
  server.on('connection', (socket) => {
    socket.send(JSON.stringify({ type: 'hello', version }));
    socket.send(JSON.stringify({ type: 'runs', runs: { [root]: progress } }));
    socket.on('message', (data) => {
      const value = JSON.parse(String(data));
      if (value.type !== 'watch' && value.type !== 'hunt') {
        return;
      }
      socket.send(JSON.stringify({ type: 'runs', runs: { [root]: progress } }));
      socket.send(
        JSON.stringify({ type: 'error', root, message: 'the run is stopping', id: value.id }),
      );
    });
  });
  for (const argv of [
    ['watch', 'on'],
    ['hunt', 'on'],
  ]) {
    const switched = cliCommand(t, root, argv);
    expect(await switched.exited).toBe(1);
    expect(switched.stdout()).toBe('');
    expect(switched.stderr()).toMatch(/the run is stopping/);
  }
});

test('a user whose worker answers with a malformed runs message before the real one still gets the real run', async (t) => {
  const root = await repository(ORIGIN);
  const { socketPath } = workerPaths(root);
  await mkdir(dirname(socketPath), { recursive: true });
  const progress = { status: 'stopping', watching: true, hunting: true, issues: [] };
  const server = new WebSocketServer({ server: createServer().listen(socketPath) });
  t.onTestFinished(async () => {
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  });
  t.onTestFinished(async () => {
    await server.options.server?.close();
  });
  const version = await packageVersion();
  server.on('connection', (socket) => {
    socket.send(JSON.stringify({ type: 'hello', version }));
    socket.send(JSON.stringify({ type: 'runs', runs: null }));
    socket.send(JSON.stringify({ type: 'runs', runs: { [root]: progress } }));
    socket.on('message', (data) => {
      const value = JSON.parse(String(data));
      if (value.type !== 'watch' && value.type !== 'hunt') {
        return;
      }
      socket.send(JSON.stringify({ type: 'runs', runs: { [root]: progress } }));
      socket.send(
        JSON.stringify({ type: 'error', root, message: 'the run is stopping', id: value.id }),
      );
    });
  });
  const switched = cliCommand(t, root, ['watch', 'on']);
  expect(await switched.exited).toBe(1);
  expect(switched.stdout()).toBe('');
  expect(switched.stderr()).toMatch(/the run is stopping/);
});

test('a user who runs watch or hunt with no worker or no run going sees that no run is going, exit code 0 and no worker started', async (t) => {
  const root = await repository(ORIGIN);
  for (const argv of [
    ['watch', 'on'],
    ['hunt', 'off'],
  ]) {
    const switched = cliCommand(t, root, argv);
    expect(await switched.exited).toBe(0);
    expect(switched.stdout()).toBe('no run is going in this repository\n');
  }
  await expect(readFile(workerPaths(root).logPath, 'utf8')).rejects.toThrow();
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const switched = cliCommand(t, root, ['watch', 'off']);
  expect(await switched.exited).toBe(0);
  expect(switched.stdout()).toBe('no run is going in this repository\n');
  expect(fake.calls.length).toBe(0);
});

async function runningInWorker(t: TestContext, root: string) {
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const other = await connect(t, workerPaths(root).socketPath);
  other.send({ type: 'start', root });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'running');
  return { fake, other };
}

async function runIssues(other: Client, root: string, controls: RunControls, issues: number[]) {
  for (const issue of issues) {
    controls.onEvent!({ kind: 'issue.start', issue });
  }
  await other.next(
    (value) => value.type === 'runs' && value.runs[root]?.issues.length === issues.length,
  );
}

test('a user who runs stop while the run waits between passes with no hunt going sees that the run stopped, exit code 0 and the wait ended', async (t) => {
  const root = await repository(ORIGIN);
  const { fake, other } = await runningInWorker(t, root);
  const slept = fake.controls().interrupts.sleep(60_000);
  const stopped = cliCommand(t, root, ['stop']);
  expect(await stopped.exited, stopped.stderr()).toBe(0);
  expect(stopped.stdout()).toBe('the run stopped\n');
  expect(await slept).toBe(false);
  fake.finish();
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'stopped');
});

test('a user who runs stop while the run is between steps of a pass with no issue held and no hunt going sees that the run is stopping and exit code 0', async (t) => {
  const root = await repository(ORIGIN);
  const { fake } = await runningInWorker(t, root);
  const stopped = cliCommand(t, root, ['stop']);
  expect(await stopped.exited, stopped.stderr()).toBe(0);
  expect(stopped.stdout()).toBe('the run is stopping\n');
  fake.finish();
});

test('a user who runs stop while the run holds issues sees that the run will stop after each of them, exit code 0 at once, and the worker go on with no signal', async (t) => {
  const root = await repository(ORIGIN);
  const { fake, other } = await runningInWorker(t, root);
  await runIssues(other, root, fake.controls(), [12, 15, 16]);
  const stopped = cliCommand(t, root, ['stop']);
  expect(await stopped.exited, stopped.stderr()).toBe(0);
  expect(stopped.stdout()).toBe('the run will stop after #12, #15 and #16\n');
  expect(fake.controls().interrupts.afterIssue()).toBe(true);
  expect(fake.controls().interrupts.afterRound()).toBe(false);
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'stopping');
  fake.finish();
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'stopped');
});

test('a user who runs stop while a hunt is going and no issue runs sees that the run will stop after its current hunt and exit code 0', async (t) => {
  const root = await repository(ORIGIN);
  const { fake } = await runningInWorker(t, root);
  fake.controls().onHunter!(() => true);
  const stopped = cliCommand(t, root, ['stop']);
  expect(await stopped.exited, stopped.stderr()).toBe(0);
  expect(stopped.stdout()).toBe('the run will stop after its current hunt\n');
  fake.finish();
});

test('a user who runs stop while the run holds issues and a hunt is going sees that the run will stop after them and its current hunt and exit code 0', async (t) => {
  const root = await repository(ORIGIN);
  const { fake, other } = await runningInWorker(t, root);
  await runIssues(other, root, fake.controls(), [12, 15]);
  fake.controls().onHunter!(() => true);
  const stopped = cliCommand(t, root, ['stop']);
  expect(await stopped.exited, stopped.stderr()).toBe(0);
  expect(stopped.stdout()).toBe('the run will stop after #12, #15 and its current hunt\n');
  fake.finish();
});

test('a user who runs stop with a worker that sends no stopping reply sees that the run will stop after its current issues and exit code 0', async (t) => {
  const root = await repository(ORIGIN);
  const { socketPath } = workerPaths(root);
  await mkdir(dirname(socketPath), { recursive: true });
  const progress = { status: 'running', watching: true, hunting: false, issues: [] };
  const server = new WebSocketServer({ server: createServer().listen(socketPath) });
  t.onTestFinished(async () => {
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  });
  t.onTestFinished(async () => {
    await server.options.server?.close();
  });
  const received: unknown[] = [];
  server.on('connection', (socket) => {
    socket.send(JSON.stringify({ type: 'hello', version: '0.0.0-old' }));
    socket.send(JSON.stringify({ type: 'runs', runs: { [root]: progress } }));
    socket.on('message', (data) => received.push(JSON.parse(String(data))));
  });
  const stopped = cliCommand(t, root, ['stop']);
  expect(await stopped.exited, stopped.stderr()).toBe(0);
  expect(stopped.stdout()).toBe('the run will stop after its current issues\n');
  expect(received.length).toBe(1);
  expect({ ...(received[0] as object), id: undefined }).toStrictEqual({
    type: 'stop',
    root,
    after: 'issue',
    id: undefined,
  });
});

test('a user who runs stop when the worker reports the run ended sees that the run stopped and exit code 0', async (t) => {
  const root = await repository(ORIGIN);
  const { socketPath } = workerPaths(root);
  await mkdir(dirname(socketPath), { recursive: true });
  const progress = {
    status: 'running',
    watching: true,
    hunting: false,
    issues: [{ issue: 12 }],
  };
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
    socket.on('message', () => socket.send(JSON.stringify({ type: 'end', root, code: 0 })));
  });
  const stopped = cliCommand(t, root, ['stop']);
  expect(await stopped.exited, stopped.stderr()).toBe(0);
  expect(stopped.stdout()).toBe('the run stopped\n');
});

test('a user who runs stop when the connection closes before a reply sees that the run stopped and exit code 0', async (t) => {
  const root = await repository(ORIGIN);
  const { socketPath } = workerPaths(root);
  await mkdir(dirname(socketPath), { recursive: true });
  const progress = {
    status: 'running',
    watching: true,
    hunting: false,
    issues: [{ issue: 12 }],
  };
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
    socket.on('message', () => socket.close());
  });
  const stopped = cliCommand(t, root, ['stop']);
  expect(await stopped.exited, stopped.stderr()).toBe(0);
  expect(stopped.stdout()).toBe('the run stopped\n');
});

test('a user who runs stop with a worker that refuses it sees the refusal on stderr and exit code 1', async (t) => {
  const root = await repository(ORIGIN);
  const { socketPath } = workerPaths(root);
  await mkdir(dirname(socketPath), { recursive: true });
  const progress = { status: 'running', watching: true, hunting: false, issues: [] };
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
      const { id } = JSON.parse(String(data)) as { id: string };
      socket.send(JSON.stringify({ type: 'error', root, message: 'the worker is stopping', id }));
    });
  });
  const stopped = cliCommand(t, root, ['stop']);
  expect(await stopped.exited).toBe(1);
  expect(stopped.stdout()).toBe('');
  expect(stopped.stderr()).toBe('the worker is stopping\n');
});

test('a user who runs stop while the run is stopping sees that it is stopping already and exit code 0', async (t) => {
  const root = await repository(ORIGIN);
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const other = await connect(t, workerPaths(root).socketPath);
  other.send({ type: 'start', root });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'running');
  other.send({ type: 'stop', root, after: 'round' });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'stopping');
  const stopped = cliCommand(t, root, ['stop']);
  expect(await stopped.exited, stopped.stderr()).toBe(0);
  expect(stopped.stdout()).toBe('the run is stopping already\n');
  expect(fake.controls().interrupts.afterRound()).toBe(true);
  fake.finish();
});

test('a user who runs stop while the run stops for an upgrade sees that it will stop and not start again, exit code 0, and the upgrade dropped', async (t) => {
  const root = await repository(ORIGIN);
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo, '0.0.0-old');
  const other = await connect(t, workerPaths(root).socketPath);
  other.send({ type: 'start', root, args: ['--watch', 'on'] });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'running');
  other.send({ type: 'hello', version: await packageVersion() });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.upgrade !== undefined);
  await runIssues(other, root, fake.controls(), [7]);
  const stopped = cliCommand(t, root, ['stop']);
  expect(await stopped.exited, stopped.stderr()).toBe(0);
  expect(stopped.stdout()).toBe('the run will stop after #7 and not start again\n');
  const dropped = await other.next(
    (value) => value.type === 'runs' && value.runs[root]?.upgrade === undefined,
  );
  expect(dropped.type === 'runs' && dropped.runs[root]!.status).toBe('stopping');
  fake.finish();
});

test('a user who runs stop with no worker or no run going sees that no run is going, exit code 0 and no worker started', async (t) => {
  const root = await repository(ORIGIN);
  const alone = cliCommand(t, root, ['stop']);
  expect(await alone.exited).toBe(0);
  expect(alone.stdout()).toBe('no run is going in this repository\n');
  await expect(readFile(workerPaths(root).logPath, 'utf8')).rejects.toThrow();
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const idle = cliCommand(t, root, ['stop']);
  expect(await idle.exited).toBe(0);
  expect(idle.stdout()).toBe('no run is going in this repository\n');
  expect(fake.calls.length).toBe(0);
});

test('a user who runs status with a run going sees the client version, the worker version, the agent CLI, its state, watching, hunting and each running issue with its step on lines of their own, exit code 0 and the run unchanged', async (t) => {
  const root = await repository(ORIGIN);
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const other = await connect(t, workerPaths(root).socketPath);
  other.send({ type: 'start', root, args: ['--hunt', 'on', '--cli', 'pi'] });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'running');
  const controls = fake.controls();
  controls.onEvent!({ kind: 'issue.start', issue: 624 });
  controls.onEvent!({ kind: 'review.start', issue: 624, round: 2 });
  controls.onEvent!({ kind: 'issue.start', issue: 625 });
  controls.onEvent!({ kind: 'issue.start', issue: 626 });
  controls.onEvent!({ kind: 'ci-checks.start', issue: 626 });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.issues.length === 3);
  const status = cliCommand(t, root, ['status']);
  expect(await status.exited, status.stderr()).toBe(0);
  expect(status.stdout()).toBe(
    [
      `client: ${await packageVersion()}`,
      `worker: ${await packageVersion()}`,
      'cli: pi',
      'state: running',
      'watching: on',
      'hunting: on',
      'issues:',
      '  #624 reviewing (round 2)',
      '  #625 starting',
      '  #626 waiting for checks',
      '',
    ].join('\n'),
  );
  expect(controls.interrupts.afterIssue()).toBe(false);
  expect(controls.hunting?.on()).toBe(true);
  expect(controls.watching?.on()).toBe(true);
  fake.finish();
});

test('a user who runs status before a run started without --cli reads its config sees no cli line, and the agent CLI of the config once the run reads it', async (t) => {
  const root = await repository(ORIGIN);
  const { fake, other } = await goingRun(t, root);
  const status = async (): Promise<string> => {
    const shown = cliCommand(t, root, ['status']);
    expect(await shown.exited, shown.stderr()).toBe(0);
    return shown.stdout().split('\n').slice(0, 3).join('\n');
  };
  const version = await packageVersion();
  expect(await status()).toBe(`client: ${version}\nworker: ${version}\nstate: running`);
  fake.controls().onEvent!({
    kind: 'run.start',
    cli: 'claude',
    log: join(root, 'run.jsonl'),
    runId: 'r',
  });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.cli === 'claude');
  expect(await status()).toBe(`client: ${version}\nworker: ${version}\ncli: claude`);
  fake.finish();
});

test('a user who runs status while two issues wait for a person sees them on one "waiting for a person" line before the issues lines', async (t) => {
  const root = await repository(ORIGIN);
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const other = await connect(t, workerPaths(root).socketPath);
  other.send({ type: 'start', root });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'running');
  const controls = fake.controls();
  controls.onEvent!({ kind: 'issues', open: 3, waiting: [612, 640] });
  controls.onEvent!({ kind: 'issue.start', issue: 641 });
  const runs = await other.next(
    (value) => value.type === 'runs' && value.runs[root]?.issues.length === 1,
  );
  expect(runs.type === 'runs' && runs.runs[root]?.waiting).toStrictEqual([612, 640]);
  const status = cliCommand(t, root, ['status']);
  expect(await status.exited, status.stderr()).toBe(0);
  expect(status.stdout()).toBe(
    [
      `client: ${await packageVersion()}`,
      `worker: ${await packageVersion()}`,
      'state: running',
      'watching: on',
      'hunting: off',
      'waiting for a person: #612, #640',
      'issues:',
      '  #641 starting',
      '',
    ].join('\n'),
  );
  fake.finish();
});

test('a user who runs status during a run with pending and blocked issues sees both lines before the issues lines', async (t) => {
  const target = await harness(t, { blockers: ['#1160'] });
  answerQueue(target, { pending: [queued(1160), queued(1162)], blocked: [queued(1161)] });
  await pendingIssues(target.context);
  const expected = ['pending: #1160, #1162', 'blocked: #1161 (by #1160)'];
  await expect
    .poll(() => queueLines(target))
    .toStrictEqual([...expected, 'issues: none, looking for one']);
  const root = await repository(ORIGIN);
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const other = await connect(t, workerPaths(root).socketPath);
  other.send({ type: 'start', root });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'running');
  const controls = fake.controls();
  for (const record of target.events) {
    controls.onEvent!(record);
  }
  controls.onEvent!({ kind: 'issue.start', issue: 641 });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.issues.length === 1);
  const status = cliCommand(t, root, ['status']);
  expect(await status.exited, status.stderr()).toBe(0);
  expect(status.stdout().split('\n').slice(5)).toStrictEqual([
    ...expected,
    'issues:',
    '  #641 starting',
    '',
  ]);
  fake.finish();
});

test('a user who runs status sees no "waiting for a person" line while no issue waits, and an answered issue leaves the line after the next read of the open issues', async (t) => {
  const root = await repository(ORIGIN);
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const other = await connect(t, workerPaths(root).socketPath);
  other.send({ type: 'start', root });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'running');
  const controls = fake.controls();
  const statusLines = async (): Promise<string> => {
    const status = cliCommand(t, root, ['status']);
    expect(await status.exited, status.stderr()).toBe(0);
    return status.stdout().split('\n').slice(5).join('\n');
  };
  const read = async (waiting: number[] | undefined): Promise<void> => {
    controls.onEvent!({ kind: 'issues', open: 2, ...(waiting === undefined ? {} : { waiting }) });
    await other.next(
      (value) =>
        value.type === 'runs' && value.runs[root]?.waiting?.length === (waiting ?? []).length,
    );
  };
  expect(await statusLines()).toBe('issues: none, looking for one\n');
  await read(undefined);
  expect(await statusLines()).toBe('issues: none, looking for one\n');
  await read([612, 640]);
  expect(await statusLines()).toBe(
    'waiting for a person: #612, #640\nissues: none, looking for one\n',
  );
  await read([640]);
  expect(await statusLines()).toBe('waiting for a person: #640\nissues: none, looking for one\n');
  await read(undefined);
  expect(await statusLines()).toBe('issues: none, looking for one\n');
  fake.finish();
});

test('a user who runs status while the worker looks for an issue or waits to look again sees "issues: none, looking for one", then "issues: none, next look in <n> minutes", and the issue lines while an issue runs', async (t) => {
  const root = await repository(ORIGIN);
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const other = await connect(t, workerPaths(root).socketPath);
  other.send({ type: 'start', root });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'running');
  const controls = fake.controls();
  const statusLine = async (): Promise<string> => {
    const status = cliCommand(t, root, ['status']);
    expect(await status.exited, status.stderr()).toBe(0);
    return status.stdout().split('\n').slice(5).join('\n');
  };
  expect(await statusLine()).toBe('issues: none, looking for one\n');
  controls.onEvent!({ kind: 'issue.start', issue: 636 });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.issues.length === 1);
  expect(await statusLine()).toBe('issues:\n  #636 starting\n');
  controls.onEvent!({ kind: 'issue.end', issue: 636 });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.issues.length === 0);
  expect(await statusLine()).toBe('issues: none, looking for one\n');
  const ago = new Date(Date.now() - 61_000).toISOString();
  controls.onEvent!({ kind: 'watch.wait', minutes: 3, ts: ago });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.looking === false);
  expect(await statusLine()).toBe('issues: none, next look in 2 minutes\n');
  controls.onEvent!({ kind: 'watch.wait', minutes: 1, ts: new Date().toISOString() });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.nextLook !== undefined);
  expect(await statusLine()).toBe('issues: none, next look in 1 minute\n');
  controls.onEvent!({ kind: 'watch.wake' });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.looking === true);
  expect(await statusLine()).toBe('issues: none, looking for one\n');
  fake.finish();
});

test('a user who runs status while a hunt runs sees "hunting: on (hunting now)", and "hunting: on" once the hunt ends', async (t) => {
  const root = await repository(ORIGIN);
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const other = await connect(t, workerPaths(root).socketPath);
  other.send({ type: 'start', root, args: ['--hunt', 'on'] });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'running');
  const controls = fake.controls();
  const statusLines = async (): Promise<string> => {
    const status = cliCommand(t, root, ['status']);
    expect(await status.exited, status.stderr()).toBe(0);
    return status.stdout().split('\n').slice(4).join('\n');
  };
  expect(await statusLines()).toBe('hunting: on\nissues: none, looking for one\n');
  controls.onEvent!({ kind: 'hunt.start' });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.hunt === true);
  expect(await statusLines()).toBe('hunting: on (hunting now)\nissues: none, looking for one\n');
  controls.onEvent!({ kind: 'issue.start', issue: 654 });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.issues.length === 1);
  expect(await statusLines()).toBe('hunting: on (hunting now)\nissues:\n  #654 starting\n');
  controls.onEvent!({ kind: 'hunt.end' });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.hunt === undefined);
  expect(await statusLines()).toBe('hunting: on\nissues:\n  #654 starting\n');
  fake.finish();
});

test('a user who runs status against an older worker with a watch run going sees the upgrade scheduled in the same output and the worker schedules it', async (t) => {
  const root = await repository(ORIGIN);
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo, '0.0.0-old');
  const other = await connect(t, workerPaths(root).socketPath);
  other.send({ type: 'start', root, args: ['--watch', 'on'] });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'running');
  const version = await packageVersion();
  const status = cliCommand(t, root, ['status']);
  expect(await status.exited, status.stderr()).toBe(0);
  expect(status.stdout()).toBe(
    [
      `client: ${version}`,
      'worker: 0.0.0-old',
      'state: upgrade scheduled',
      'watching: on',
      'hunting: off',
      `upgrade: stopping for ${version}`,
      'issues: none',
      '',
    ].join('\n'),
  );
  const updated = await other.next(
    (value) =>
      value.type === 'runs' &&
      value.runs[root]?.upgrade?.from === '0.0.0-old' &&
      value.runs[root]?.upgrade?.to === version,
  );
  expect(updated.type === 'runs' && updated.runs[root]?.upgrade).toStrictEqual({
    from: '0.0.0-old',
    to: version,
    resumes: true,
  });
  other.send({ type: 'stop', root });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.upgrade === undefined);
  fake.finish();
});

test('a user who runs status while the run stops for an upgrade sees the state upgrade scheduled, the upgrade line and "issues: none"', async (t) => {
  const root = await repository(ORIGIN);
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo, '0.0.0-old');
  const other = await connect(t, workerPaths(root).socketPath);
  other.send({ type: 'start', root });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'running');
  other.send({ type: 'hello', version: await packageVersion() });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.upgrade !== undefined);
  const status = cliCommand(t, root, ['status']);
  expect(await status.exited, status.stderr()).toBe(0);
  expect(status.stdout()).toBe(
    [
      `client: ${await packageVersion()}`,
      'worker: 0.0.0-old',
      'state: upgrade scheduled',
      'watching: on',
      'hunting: off',
      `upgrade: stopping for ${await packageVersion()}`,
      'issues: none',
      '',
    ].join('\n'),
  );
  fake.finish();
});

test('a user who runs status with no worker or no run going sees that no run is going, exit code 0 and no worker started', async (t) => {
  const root = await repository(ORIGIN);
  const alone = cliCommand(t, root, ['status']);
  expect(await alone.exited).toBe(0);
  expect(alone.stdout()).toBe('no run is going in this repository\n');
  await expect(readFile(workerPaths(root).logPath, 'utf8')).rejects.toThrow();
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const idle = cliCommand(t, root, ['status']);
  expect(await idle.exited).toBe(0);
  expect(idle.stdout()).toBe('no run is going in this repository\n');
  expect(fake.calls.length).toBe(0);
});

test('a user who runs watch or hunt with no value or another value sees an error and exit code 1', async (t) => {
  const root = await repository(ORIGIN);
  for (const argv of [['watch'], ['hunt', 'yes']]) {
    const switched = cliCommand(t, root, argv);
    expect(await switched.exited).toBe(1);
    expect(switched.stderr()).toMatch(new RegExp(`\`${argv[0]}\` takes \`on\` or \`off\``));
  }
});

test('a user who runs start with no worker sees a worker start in the background with its output in .next-issue/worker.log, the started line and exit code 0', async (t) => {
  const root = await repository(ORIGIN);
  expectNoWorkerLeft(t, root);
  const started = startCommand(t, root, []);
  expect(await started.exited, started.stderr()).toBe(0);
  expect(withoutSetupNotes(started.stderr())).toBe(STARTED);
  const log = (await readFile(workerPaths(root).logPath, 'utf8'))!;
  expect(log).toMatch(/^\d\d:\d\d:\d\d worker\.start version=\S+ pid=\d+ socket=.*worker\.sock$/m);
});

test('a user who runs start while an idle worker is alive sees the run go in that worker, the started line and nothing on stdout', async (t) => {
  const root = await repository(ORIGIN);
  expectNoWorkerLeft(t, root);
  const env = await idleGh(t);
  const worker = spawn(process.execPath, [CLI, 'serve'], { cwd: root, env });
  let workerOutput = '';
  worker.stderr.on('data', (chunk) => (workerOutput += chunk));
  await until(() => workerOutput.includes('worker.start'), 'the worker to listen');
  const started = startCommand(t, root, ['--watch', 'off'], env);
  expect(await started.exited).toBe(0);
  await until(() => / run\.start /.test(workerOutput), 'the run to start in the worker');
  expect(withoutSetupNotes(started.stderr())).toBe(STARTED);
  expect(started.stdout()).toBe('');
});

test('a user who runs start while an older idle worker is alive sees it close and the run go in a new worker', async (t) => {
  const root = await repository(ORIGIN);
  expectNoWorkerLeft(t, root);
  const fake = fakeRuns();
  const older = await fakeWorker(t, root, fake.runRepo, '0.0.0-old');
  const started = startCommand(t, root, []);
  await older.closed;
  expect(await started.exited, started.stderr()).toBe(0);
  expect(withoutSetupNotes(started.stderr())).toBe(STARTED);
  expect(fake.calls.length).toBe(0);
});

test('a user who runs start while an older worker has a watch run going sees the status with the coming update and exit code 0, and the run go on in the newer worker with the hunting start switched on', async (t) => {
  const root = await repository(ORIGIN);
  expectNoWorkerLeft(t, root);
  await idleGh(t);
  const fake = fakeRuns();
  const older = await fakeWorker(t, root, fake.runRepo, '0.0.0-old');
  const other = await connect(t, workerPaths(root).socketPath);
  other.send({ type: 'start', root, args: ['--watch', 'on'] });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'running');
  const started = startCommand(t, root, ['--hunt', 'on']);
  expect(await started.exited, started.stderr()).toBe(0);
  const version = await packageVersion();
  expect(withoutSetupNotes(started.stderr())).toBe(
    [
      'a run is going already',
      `client: ${version}`,
      'worker: 0.0.0-old',
      'state: upgrade scheduled',
      'watching: on',
      'hunting: on',
      `upgrade: stopping for ${version}`,
      'issues: none',
      '',
    ].join('\n'),
  );
  expect(fake.calls.length).toBe(1);
  fake.finish();
  await older.closed;
  let newer: Connection | undefined;
  while (newer?.runs[root] === undefined) {
    newer?.close();
    await sleep(50);
    newer = await findWorker(root);
  }
  t.onTestFinished(async () => {
    await newer.close();
  });
  expect(newer.version).toBe(version);
  expect(newer.runs[root]?.watching).toBe(true);
  expect(newer.runs[root]?.hunting).toBe(true);
});

async function goingRun(t: TestContext, root: string, args: string[] = []) {
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const other = await connect(t, workerPaths(root).socketPath);
  other.send({ type: 'start', root, args });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'running');
  return { fake, other };
}

async function statusLines(
  worker: string,
  watching: string,
  hunting: string,
  issues = 'issues: none, looking for one',
): Promise<string> {
  return [
    'a run is going already',
    `client: ${await packageVersion()}`,
    `worker: ${worker}`,
    'state: running',
    `watching: ${watching}`,
    `hunting: ${hunting}`,
    issues,
    '',
  ].join('\n');
}

test('a user who runs start while a run is going sees the status of that run on stderr, exit code 0, and the run keep going with its settings and no second run', async (t) => {
  const root = await repository(ORIGIN);
  const { fake } = await goingRun(t, root, ['--hunt', 'on']);
  const started = startCommand(t, root, []);
  expect(await started.exited, started.stderr()).toBe(0);
  expect(withoutSetupNotes(started.stderr())).toBe(
    await statusLines(await packageVersion(), 'on', 'on'),
  );
  expect(started.stdout()).toBe('');
  expect(fake.calls.length).toBe(1);
  expect(fake.controls().interrupts.afterIssue()).toBe(false);
  expect(fake.controls().hunting?.on()).toBe(true);
  fake.finish();
});

test('a user who runs start with --watch or --hunt while a run is going sees the run switch to the given settings, the new settings in the status and exit code 0', async (t) => {
  const root = await repository(ORIGIN);
  const { fake } = await goingRun(t, root);
  for (const [args, watchingText, huntingText, watching, hunting] of [
    [['--hunt', 'on'], 'on', 'on', true, true],
    [['--watch', 'off'], 'off', 'off', false, false],
    [['--watch', 'on', '--hunt', 'off'], 'on', 'off', true, false],
  ] as const) {
    const started = startCommand(t, root, [...args]);
    expect(await started.exited, started.stderr()).toBe(0);
    expect(withoutSetupNotes(started.stderr())).toBe(
      await statusLines(await packageVersion(), watchingText, huntingText),
    );
    expect(fake.controls().watching?.on()).toBe(watching);
    expect(fake.controls().hunting?.on()).toBe(hunting);
  }
  expect(fake.calls.length).toBe(1);
  fake.finish();
});

const CANCELLED = /scheduled stop was cancelled/i;

async function stopRun(other: Client, root: string, after: 'issue' | 'round' | 'now' = 'issue') {
  other.send({ type: 'stop', root, after });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'stopping');
}

async function statusOutput(t: TestContext, root: string): Promise<string> {
  const status = cliCommand(t, root, ['status']);
  expect(await status.exited, status.stderr()).toBe(0);
  return status.stdout();
}

test('a user who runs start after a stop sees that the scheduled stop was cancelled, exit code 0, and status showing the run running', async (t) => {
  const root = await repository(ORIGIN);
  const { fake, other } = await goingRun(t, root);
  await stopRun(other, root);
  const started = startCommand(t, root, []);
  expect(await started.exited, started.stderr()).toBe(0);
  expect(started.stderr()).toMatch(CANCELLED);
  expect(await statusOutput(t, root)).toMatch(/^state: running$/m);
  expect(fake.controls().interrupts.afterIssue()).toBe(false);
  expect(fake.calls.length).toBe(1);
  fake.finish();
});

test('a user who runs start with --watch off or --hunt on after a stop sees the stop cancelled and the run take the flags', async (t) => {
  for (const [flags, watching, hunting] of [
    [['--watch', 'off'], false, false],
    [['--hunt', 'on'], true, true],
  ] as const) {
    const root = await repository(ORIGIN);
    const { fake, other } = await goingRun(t, root, ['--watch', 'on']);
    await stopRun(other, root);
    const started = startCommand(t, root, [...flags]);
    expect(await started.exited, started.stderr()).toBe(0);
    expect(started.stderr()).toMatch(CANCELLED);
    expect(fake.controls().interrupts.afterIssue()).toBe(false);
    expect(fake.controls().watching?.on()).toBe(watching);
    expect(fake.controls().hunting?.on()).toBe(hunting);
    fake.finish();
  }
});

test('a user who runs start after a stop after the round or a stop at once sees start fail with exit code 1 and the stop go on', async (t) => {
  for (const after of ['round', 'now'] as const) {
    const root = await repository(ORIGIN);
    const { fake, other } = await goingRun(t, root);
    await stopRun(other, root, after);
    const started = startCommand(t, root, ['--hunt', 'on']);
    expect(await started.exited).toBe(1);
    expect(started.stderr()).toMatch(/^the run is stopping$/m);
    expect(fake.controls().interrupts.afterRound()).toBe(true);
    expect(fake.controls().hunting?.on()).toBe(false);
    expect(fake.calls.length).toBe(1);
    fake.finish();
  }
});

test('a user who runs status after a stop that start can cancel sees the state stop scheduled with the hint to run start', async (t) => {
  const root = await repository(ORIGIN);
  const { fake, other } = await goingRun(t, root);
  await stopRun(other, root);
  expect(await statusOutput(t, root)).toMatch(/^state: stop scheduled \(run start to cancel\)$/m);
  fake.finish();
});

test('a user who runs status after a stop that start cannot cancel sees the state stop scheduled with no hint', async (t) => {
  for (const after of ['round', 'now'] as const) {
    const root = await repository(ORIGIN);
    const { fake, other } = await goingRun(t, root);
    await stopRun(other, root, after);
    expect(await statusOutput(t, root)).toMatch(/^state: stop scheduled$/m);
    fake.finish();
  }
});

test('a user who runs status after a stop and a signal to the worker sees the state stop scheduled with no hint', async (t) => {
  const root = await repository(ORIGIN);
  const fake = fakeRuns();
  const worker = await fakeWorker(t, root, fake.runRepo);
  const other = await connect(t, workerPaths(root).socketPath);
  other.send({ type: 'start', root });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'running');
  await stopRun(other, root);
  worker.signalled();
  expect(await statusOutput(t, root)).toMatch(/^state: stop scheduled$/m);
  fake.finish();
});

async function upgradingRun(t: TestContext, root: string) {
  const { fake, other } = await goingRun(t, root, ['--watch', 'on']);
  other.send({ type: 'hello', version: '999.0.0' });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.upgrade !== undefined);
  return { fake, other };
}

test('a user who runs start while the run stops for an upgrade sees the upgrade stay scheduled and no stop cancelled', async (t) => {
  const root = await repository(ORIGIN);
  const { fake } = await upgradingRun(t, root);
  const started = startCommand(t, root, []);
  expect(await started.exited, started.stderr()).toBe(0);
  expect(started.stderr()).not.toMatch(CANCELLED);
  expect(await statusOutput(t, root)).toMatch(/^state: upgrade scheduled$/m);
  expect(fake.controls().interrupts.afterIssue()).toBe(true);
  fake.finish();
});

test('a user who runs stop while an upgrade is pending and then start on a watching run sees the stop cancelled and the upgrade scheduled again', async (t) => {
  const root = await repository(ORIGIN);
  const { fake, other } = await upgradingRun(t, root);
  other.send({ type: 'stop', root });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.upgrade === undefined);
  const started = startCommand(t, root, []);
  expect(await started.exited, started.stderr()).toBe(0);
  expect(started.stderr()).toMatch(CANCELLED);
  expect(await statusOutput(t, root)).toMatch(/^state: upgrade scheduled$/m);
  expect(fake.controls().interrupts.afterIssue()).toBe(true);
  fake.finish();
});

function deferred() {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function watchingRunWithHeldIssue(
  t: TestContext,
  root: string,
  args: string[],
  numbers = [1, 2],
) {
  const fake = fakeRuns();
  const firstClaimed = deferred();
  const firstReleased = deferred();
  const secondClaimed = deferred();
  const firstHunting = deferred();
  const firstHuntReleased = deferred();
  const secondHunting = deferred();
  let hunts = 0;
  await fakeWorker(t, root, (served, parsed, controls) => {
    void fake.runRepo(served, parsed, controls);
    return watchIssues({
      issues: async () => numbers.map((number) => ({ ...ISSUE, number })),
      process: async ({ number }) => {
        if (number === 1) {
          firstClaimed.resolve();
          await firstReleased.promise;
        } else {
          secondClaimed.resolve();
        }
        return { issue: number, outcome: 'done', ciFixes: 0, reviewRounds: 0, ms: 0 };
      },
      stop: controls.interrupts.afterIssue,
      hunter: {
        cap: 1,
        ready: async () => [],
        hunt: async () => {
          hunts += 1;
          if (hunts === 1) {
            firstHunting.resolve();
            await firstHuntReleased.promise;
          } else {
            secondHunting.resolve();
          }
          return false;
        },
        wait: (_minutes, signal) =>
          new Promise((resolve) => {
            if (signal.aborted) {
              resolve();
            }
            signal.addEventListener('abort', () => resolve(), { once: true });
          }),
      },
      hunting: controls.hunting,
      watching: controls.watching,
      wait: (minutes, woken) => controls.interrupts.sleep(minutes * 60_000, woken),
      passEnd: async () => undefined,
      unreadable: () => undefined,
      unavailable: () => undefined,
      agentCalls: () => 0,
    }).then(() => 0);
  });
  const other = await connect(t, workerPaths(root).socketPath);
  other.send({ type: 'start', root, args });
  await (numbers.length === 0 ? firstHunting : firstClaimed).promise;
  const end = async (): Promise<void> => {
    firstReleased.resolve();
    other.send({ type: 'stop', root });
    await other.next((value) => value.type === 'end');
  };
  return {
    other,
    firstReleased,
    secondClaimed: secondClaimed.promise,
    firstHunting: firstHunting.promise,
    firstHuntReleased,
    secondHunting: secondHunting.promise,
    end,
  };
}

test('a user who runs start after a stop of a watching run sees the run claim the next ready issue once its current issue ends', async (t) => {
  const root = await repository(ORIGIN);
  const run = await watchingRunWithHeldIssue(t, root, ['--watch', 'on']);
  await stopRun(run.other, root);
  const started = startCommand(t, root, []);
  expect(await started.exited, started.stderr()).toBe(0);
  run.firstReleased.resolve();
  await run.secondClaimed;
  expect(await statusOutput(t, root)).toMatch(/^state: running$/m);
  await run.end();
});

test('a user who runs start after a stop sees the watching run go on when another running issue then fails with a rate limit', async (t) => {
  const root = await repository(ORIGIN);
  const fake = fakeRuns();
  const bothClaimed = deferred();
  const firstReleased = deferred();
  const firstSettled = deferred();
  const secondFailing = deferred();
  const secondRetried = deferred();
  const retryReleased = deferred();
  const ran = deferred();
  let secondClaims = 0;
  await fakeWorker(t, root, (served, parsed, controls) => {
    void fake.runRepo(served, parsed, controls);
    return watchIssues({
      concurrency: 2,
      issues: async (running) => {
        if (running?.has(2) === true && !running.has(1)) {
          firstSettled.resolve();
        }
        return [1, 2].map((number) => ({ ...ISSUE, number }));
      },
      process: async ({ number }) => {
        if (number === 1) {
          await firstReleased.promise;
        } else {
          secondClaims += 1;
          bothClaimed.resolve();
          if (secondClaims === 1) {
            await secondFailing.promise;
            throw new AccountError('fixer', 'rate_limit', 'slow down');
          }
          secondRetried.resolve();
          await retryReleased.promise;
        }
        return { issue: number, outcome: 'done', ciFixes: 0, reviewRounds: 0, ms: 0 };
      },
      stop: controls.interrupts.afterIssue,
      watching: controls.watching,
      wait: async () => true,
      passEnd: async () => undefined,
      unreadable: () => undefined,
      unavailable: () => undefined,
      agentCalls: () => 0,
    }).then(() => {
      ran.resolve();
      return 0;
    });
  });
  const other = await connect(t, workerPaths(root).socketPath);
  other.send({ type: 'start', root, args: ['--watch', 'on'] });
  await bothClaimed.promise;
  await stopRun(other, root);
  firstReleased.resolve();
  await firstSettled.promise;
  const started = startCommand(t, root, []);
  expect(await started.exited, started.stderr()).toBe(0);
  secondFailing.resolve();
  const next = await Promise.race([
    secondRetried.promise.then(() => 'claimed again'),
    ran.promise.then(() => 'run ended'),
  ]);
  expect(next).toBe('claimed again');
  other.send({ type: 'stop', root });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'stopping');
  retryReleased.resolve();
  await ran.promise;
});

test('a user who runs start after a stop that ended the hunting of a run sees that run hunt again', async (t) => {
  const root = await repository(ORIGIN);
  const run = await watchingRunWithHeldIssue(t, root, ['--hunt', 'on']);
  await run.firstHunting;
  await stopRun(run.other, root);
  run.firstHuntReleased.resolve();
  const started = startCommand(t, root, []);
  expect(await started.exited, started.stderr()).toBe(0);
  await run.secondHunting;
  await run.end();
});

test('a user who runs start after a stop of a run that holds no issue and is hunting sees that run go on and hunt again', async (t) => {
  const root = await repository(ORIGIN);
  const run = await watchingRunWithHeldIssue(t, root, ['--hunt', 'on'], []);
  await stopRun(run.other, root);
  const started = startCommand(t, root, []);
  expect(await started.exited, started.stderr()).toBe(0);
  run.firstHuntReleased.resolve();
  await run.secondHunting;
  expect(await statusOutput(t, root)).toMatch(/^state: running$/m);
  await run.end();
});

test('a user who runs a newer start with --watch off after a stop after the round in a worker that joins runs sees start fail with exit code 1 and the run keep watching', async (t) => {
  const root = await repository(ORIGIN);
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo, '0.0.0-old');
  const other = await connect(t, workerPaths(root).socketPath);
  other.send({ type: 'start', root });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'running');
  other.send({ type: 'stop', root, after: 'round' });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'stopping');
  const started = startCommand(t, root, ['--watch', 'off']);
  expect(await started.exited).toBe(1);
  expect(started.stderr()).toMatch(/^the run is stopping$/m);
  expect(fake.controls().watching?.on()).toBe(true);
  expect(fake.controls().interrupts.afterRound()).toBe(true);
  fake.finish();
});

async function olderStartWorker(t: TestContext, root: string, watching: boolean) {
  const { socketPath } = workerPaths(root);
  await mkdir(dirname(socketPath), { recursive: true });
  const progress = { status: 'running', watching, hunting: false, issues: [] };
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
      } else if (value.type === 'watch' || value.type === 'hunt') {
        if (value.type === 'watch') {
          progress.watching = value.on;
        } else {
          Object.assign(progress, { hunting: value.on, watching: true });
        }
        socket.send(JSON.stringify({ type: 'runs', runs: { [root]: progress } }));
      }
    });
  });
  return progress;
}

test('a user who starts hunting at high severity against an older worker is told to restart and sees watching and hunting stay off', async (t) => {
  const root = await repository(ORIGIN);
  const progress = await olderStartWorker(t, root, false);
  const started = startCommand(t, root, [
    '--watch',
    'on',
    '--hunt',
    'on',
    '--hunt-severity',
    'high',
  ]);
  expect(await started.exited, withoutSetupNotes(started.stderr())).toBe(1);
  expect(started.stderr()).toMatch(
    /cannot switch the hunt severity\. Stop the run, then start it again/,
  );
  expect(progress.watching).toBe(false);
  expect(progress.hunting).toBe(false);
});

test('a user who runs start --hunt on while a worker older than request ids has a run going sees the run switch hunting on, the status and exit code 0', async (t) => {
  const root = await repository(ORIGIN);
  await olderStartWorker(t, root, true);
  const started = startCommand(t, root, ['--hunt', 'on']);
  expect(await started.exited, started.stderr()).toBe(0);
  expect(withoutSetupNotes(started.stderr())).toBe(
    await statusLines('0.0.0-old', 'on', 'on', 'issues: none'),
  );
});

test('a user who runs start --watch off while an older worker refuses the start as going and never answers the watch switch sees the worker did not answer and exit code 1 within about 5 seconds', async (t) => {
  const root = await repository(ORIGIN);
  const { socketPath } = workerPaths(root);
  await mkdir(dirname(socketPath), { recursive: true });
  const progress = { status: 'running', watching: true, hunting: false, issues: [] };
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
      }
    });
  });
  const startedAt = Date.now();
  const started = startCommand(t, root, ['--watch', 'off']);
  expect(await started.exited).toBe(1);
  expect(started.stderr()).toMatch(/^the next-issue worker did not answer$/m);
  expect(Date.now() - startedAt < 15_000).toBeTruthy();
});

async function olderToggleWorker(t: TestContext, root: string, answers: boolean): Promise<void> {
  const { socketPath } = workerPaths(root);
  await mkdir(dirname(socketPath), { recursive: true });
  const progress = { status: 'running', watching: true, hunting: false, issues: [] };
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
      if (!answers) {
        return;
      }
      if (value.type === 'hunt') {
        Object.assign(progress, value.on ? { hunting: true, watching: true } : { hunting: false });
      } else if (value.type === 'watch') {
        Object.assign(
          progress,
          value.on ? { watching: true } : { watching: false, hunting: false },
        );
      } else {
        return;
      }
      socket.send(JSON.stringify({ type: 'runs', runs: { [root]: progress } }));
    });
  });
}

test('a user who runs hunt or watch while a worker older than request ids has a run going sees the run switch, the new setting printed and exit code 0', async (t) => {
  const root = await repository(ORIGIN);
  await olderToggleWorker(t, root, true);
  for (const [argv, printed] of [
    [['hunt', 'on'], 'watching on, hunting on\n'],
    [['hunt', 'off'], 'watching on, hunting off\n'],
    [['watch', 'off'], 'watching off, hunting off\n'],
    [['watch', 'on'], 'watching on, hunting off\n'],
  ] as const) {
    const switched = cliCommand(t, root, [...argv]);
    expect(await switched.exited, switched.stderr()).toBe(0);
    expect(switched.stdout()).toBe(printed);
  }
});

test('a user who runs hunt on while an older worker never answers the switch sees the worker did not answer and exit code 1', async (t) => {
  const root = await repository(ORIGIN);
  await olderToggleWorker(t, root, false);
  const switched = cliCommand(t, root, ['hunt', 'on']);
  expect(await switched.exited).toBe(1);
  expect(switched.stdout()).toBe('');
  expect(switched.stderr()).toMatch(/^the next-issue worker did not answer$/m);
});

test('a user who runs stop while the run stops for an upgrade with no issue held and no hunt going sees that it is stopping and will not start again', async (t) => {
  const root = await repository(ORIGIN);
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo, '0.0.0-old');
  const other = await connect(t, workerPaths(root).socketPath);
  other.send({ type: 'start', root, args: ['--watch', 'on'] });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'running');
  other.send({ type: 'hello', version: await packageVersion() });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.upgrade !== undefined);
  const stopped = cliCommand(t, root, ['stop']);
  expect(await stopped.exited, stopped.stderr()).toBe(0);
  expect(stopped.stdout()).toBe('the run is stopping and will not start again\n');
  fake.finish();
});

test('a user who runs start --cli pi gets the run started with the CLI pi', async (t) => {
  const root = await repository(ORIGIN);
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const started = startCommand(t, root, ['--cli', 'pi']);
  expect(await started.exited, started.stderr()).toBe(0);
  expect(fake.calls[0]?.args.cli).toBe('pi');
  fake.finish();
});

test('a user who runs start with --cli and no value or another value sees an error and exit code 1', async (t) => {
  const root = await repository(ORIGIN);
  for (const args of [['--cli'], ['--cli', 'gemini']]) {
    const started = startCommand(t, root, args);
    expect(await started.exited).toBe(1);
    expect(started.stderr()).toMatch(/`--cli` takes `pi`, `claude` or `codex`/);
  }
});

test('a user who runs start --cli claude while a run with the CLI pi runs no issue sees exit code 0, cli: claude and no next cli line in the status, the next claims on claude and the config file unchanged', async (t) => {
  const root = await repository(ORIGIN);
  const configPath = join(root, '.next-issue', 'config.json');
  const config = await readFile(configPath, 'utf8');
  const { fake } = await goingRun(t, root, ['--cli', 'pi']);
  const started = startCommand(t, root, ['--cli', 'claude', '--watch', 'off']);
  expect(await started.exited, started.stderr()).toBe(0);
  expect(started.stderr()).toMatch(/^cli: claude\nstate: running\n/m);
  expect(fake.controls().claimCli?.()).toBe('claude');
  expect(fake.controls().watching.on()).toBe(false);
  expect(fake.calls.length).toBe(1);
  expect(await readFile(configPath, 'utf8')).toBe(config);
  fake.finish();
});

test('a user who runs start --cli claude while an issue and a hunt run with the CLI pi sees cli: pi and next cli: claude in the status until both end, then cli: claude while an issue claimed after the switch runs', async (t) => {
  const root = await repository(ORIGIN);
  const { fake } = await goingRun(t, root, ['--cli', 'pi', '--hunt', 'on']);
  const controls = fake.controls();
  const status = async (): Promise<string> => {
    const shown = cliCommand(t, root, ['status']);
    expect(await shown.exited, shown.stderr()).toBe(0);
    return shown.stdout().split('\n').slice(2, 4).join('\n');
  };
  controls.onEvent!({ kind: 'issue.start', issue: 624 });
  controls.onEvent!({ kind: 'hunt.start' });
  const started = startCommand(t, root, ['--cli', 'claude']);
  expect(await started.exited, started.stderr()).toBe(0);
  expect(started.stderr()).toMatch(/^cli: pi\nnext cli: claude\nstate: running\n/m);
  expect(controls.claimCli?.()).toBe('claude');
  controls.onEvent!({ kind: 'issue.start', issue: 625 });
  controls.onEvent!({ kind: 'issue.end', issue: 624 });
  expect(await status()).toBe('cli: pi\nnext cli: claude');
  controls.onEvent!({ kind: 'hunt.end' });
  expect(await status()).toBe('cli: claude\nstate: running');
  fake.finish();
});

test('a user who runs start --cli codex while a switch to claude waits sees next cli: codex, and then start --cli pi cancels the switch with no next cli line', async (t) => {
  const root = await repository(ORIGIN);
  const { fake } = await goingRun(t, root, ['--cli', 'pi']);
  fake.controls().onEvent!({ kind: 'issue.start', issue: 624 });
  for (const [cli, lines] of [
    ['claude', 'cli: pi\nnext cli: claude'],
    ['codex', 'cli: pi\nnext cli: codex'],
    ['pi', 'cli: pi\nstate: running'],
  ] as const) {
    const started = startCommand(t, root, ['--cli', cli]);
    expect(await started.exited, started.stderr()).toBe(0);
    expect(withoutSetupNotes(started.stderr()).split('\n').slice(3, 5).join('\n')).toBe(lines);
    expect(fake.controls().claimCli?.()).toBe(cli);
  }
  fake.finish();
});

test('a user who runs start --cli codex while an issue on pi and an issue on claude run sees cli: pi, then cli: claude after the pi issue ends, with next cli: codex until the claude issue ends', async (t) => {
  const root = await repository(ORIGIN);
  const { fake } = await goingRun(t, root, ['--cli', 'pi']);
  const controls = fake.controls();
  const status = async (): Promise<string> => {
    const shown = cliCommand(t, root, ['status']);
    expect(await shown.exited, shown.stderr()).toBe(0);
    return shown.stdout().split('\n').slice(2, 4).join('\n');
  };
  controls.onEvent!({ kind: 'issue.start', issue: 1 });
  const toClaude = startCommand(t, root, ['--cli', 'claude']);
  expect(await toClaude.exited, toClaude.stderr()).toBe(0);
  controls.onEvent!({ kind: 'issue.start', issue: 2 });
  const toCodex = startCommand(t, root, ['--cli', 'codex']);
  expect(await toCodex.exited, toCodex.stderr()).toBe(0);
  expect(await status()).toBe('cli: pi\nnext cli: codex');
  controls.onEvent!({ kind: 'issue.end', issue: 1 });
  expect(await status()).toBe('cli: claude\nnext cli: codex');
  controls.onEvent!({ kind: 'issue.end', issue: 2 });
  expect(await status()).toBe('cli: codex\nstate: running');
  fake.finish();
});

test('a user who switches pi to claude to codex and back to pi while an issue on claude runs sees cli: claude and next cli: pi until the claude issue ends', async (t) => {
  const root = await repository(ORIGIN);
  const { fake } = await goingRun(t, root, ['--cli', 'pi']);
  const controls = fake.controls();
  const status = async (): Promise<string> => {
    const shown = cliCommand(t, root, ['status']);
    expect(await shown.exited, shown.stderr()).toBe(0);
    return shown.stdout().split('\n').slice(2, 4).join('\n');
  };
  controls.onEvent!({ kind: 'issue.start', issue: 1 });
  for (const cli of ['claude', 'codex', 'pi']) {
    const switched = startCommand(t, root, ['--cli', cli]);
    expect(await switched.exited, switched.stderr()).toBe(0);
    if (cli === 'claude') {
      controls.onEvent!({ kind: 'issue.start', issue: 2 });
    }
  }
  expect(controls.claimCli?.()).toBe('pi');
  expect(await status()).toBe('cli: claude\nnext cli: pi');
  controls.onEvent!({ kind: 'issue.end', issue: 2 });
  expect(await status()).toBe('cli: pi\nstate: running');
  fake.finish();
});

test('a user who runs start --cli claude after a stop of a run with the CLI pi sees the stop cancelled and the run switch to claude', async (t) => {
  const root = await repository(ORIGIN);
  const { fake, other } = await goingRun(t, root, ['--cli', 'pi']);
  await stopRun(other, root);
  const started = startCommand(t, root, ['--cli', 'claude']);
  expect(await started.exited, started.stderr()).toBe(0);
  expect(started.stderr()).toMatch(CANCELLED);
  expect(fake.controls().claimCli?.()).toBe('claude');
  expect(fake.controls().interrupts.afterIssue()).toBe(false);
  fake.finish();
});

test('a user who runs start --cli claude while an older worker has a run with the CLI pi going sees that the worker cannot switch the CLI and to stop the run and start it again, exit code 1, and the run keep pi', async (t) => {
  const root = await repository(ORIGIN);
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo, '0.0.0-old');
  const other = await connect(t, workerPaths(root).socketPath);
  other.send({ type: 'start', root, args: ['--watch', 'off', '--cli', 'pi'] });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'running');
  const started = startCommand(t, root, ['--cli', 'claude']);
  expect(await started.exited).toBe(1);
  expect(started.stderr()).toMatch(
    /the worker of the going run is older than next-issue, so it cannot switch the CLI\. Stop the run, then start it again/,
  );
  expect(fake.controls().claimCli?.()).toBe('pi');
  fake.finish();
});

test('a user who runs start --cli pi while a run started without --cli has not read its config yet sees that the run has not read its CLI and exit code 1, and the run go on unchanged', async (t) => {
  const root = await repository(ORIGIN);
  const { fake } = await goingRun(t, root);
  const refused = startCommand(t, root, ['--cli', 'pi', '--watch', 'off']);
  expect(await refused.exited).toBe(1);
  expect(refused.stderr()).toMatch(/the run has not read its CLI yet, try again soon/);
  expect(fake.calls.length).toBe(1);
  expect(fake.controls().watching.on()).toBe(true);
  fake.finish();
});

test('a user who runs start --hunt-severity high gets the run started hunting at high, and status shows hunt severity: high', async (t) => {
  const root = await repository(ORIGIN);
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const started = startCommand(t, root, ['--hunt', 'on', '--hunt-severity', 'high']);
  expect(await started.exited, started.stderr()).toBe(0);
  expect(fake.calls[0]?.args.huntSeverity).toBe('high');
  expect(fake.controls().huntSeverity?.()).toBe('high');
  const status = cliCommand(t, root, ['status']);
  expect(await status.exited, status.stderr()).toBe(0);
  expect(status.stdout()).toMatch(/^hunting: on\nhunt severity: high$/m);
  fake.finish();
});

test('a user who runs start with --hunt-severity and another value sees an error that names the flag, exit code 1 and no run started', async (t) => {
  const root = await repository(ORIGIN);
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const started = startCommand(t, root, ['--hunt-severity', 'critical']);
  expect(await started.exited).toBe(1);
  expect(started.stderr()).toMatch(/`--hunt-severity` takes `high`, `medium` or `low`/);
  expect(fake.calls.length).toBe(0);
});

test('a user who runs start --hunt-severity low while a run hunting at high is going sees the run switch to low, hunt severity: low in the status and exit code 0', async (t) => {
  const root = await repository(ORIGIN);
  const { fake } = await goingRun(t, root, ['--hunt', 'on', '--hunt-severity', 'high']);
  const started = startCommand(t, root, ['--hunt-severity', 'low']);
  expect(await started.exited, started.stderr()).toBe(0);
  expect(started.stderr()).toMatch(/^a run is going already$/m);
  expect(started.stderr()).toMatch(/^hunting: on\nhunt severity: low$/m);
  expect(fake.controls().huntSeverity?.()).toBe('low');
  expect(fake.calls.length).toBe(1);
  fake.finish();
});

test('a user who runs hunt on --severity low with a run going sees the run hunt at low and the severity printed, and a later hunt on keeps low', async (t) => {
  const root = await repository(ORIGIN);
  const { fake } = await goingRun(t, root, ['--hunt-severity', 'high']);
  for (const argv of [
    ['hunt', 'on', '--severity', 'low'],
    ['hunt', 'on'],
  ]) {
    const switched = cliCommand(t, root, argv);
    expect(await switched.exited, switched.stderr()).toBe(0);
    expect(switched.stdout()).toBe('watching on, hunting on, hunt severity low\n');
    expect(fake.controls().hunting?.on()).toBe(true);
    expect(fake.controls().huntSeverity?.()).toBe('low');
  }
  fake.finish();
});

test('a user who runs hunt on --severity with another value sees an error that names the flag, exit code 1 and the run unchanged', async (t) => {
  const root = await repository(ORIGIN);
  const { fake } = await goingRun(t, root, ['--hunt-severity', 'high']);
  const switched = cliCommand(t, root, ['hunt', 'on', '--severity', 'critical']);
  expect(await switched.exited).toBe(1);
  expect(switched.stderr()).toMatch(/`--severity` takes `high`, `medium` or `low`/);
  expect(fake.controls().hunting?.on()).toBe(false);
  expect(fake.controls().huntSeverity?.()).toBe('high');
  fake.finish();
});

test('a user who runs hunt on --severity low while a worker older than next-issue has a run going sees that the worker cannot switch the hunt severity, exit code 1 and hunting still off', async (t) => {
  const root = await repository(ORIGIN);
  await olderToggleWorker(t, root, true);
  const switched = cliCommand(t, root, ['hunt', 'on', '--severity', 'low']);
  expect(await switched.exited).toBe(1);
  expect(switched.stderr()).toMatch(
    /the worker of the going run is older than next-issue, so it cannot switch the hunt severity\. Stop the run, then start it again/,
  );
  const status = cliCommand(t, root, ['status']);
  expect(await status.exited, status.stderr()).toBe(0);
  expect(status.stdout()).toMatch(/^hunting: off$/m);
});
