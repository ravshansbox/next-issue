import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { dirname, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { WebSocket, WebSocketServer } from 'ws';
import { hasCode } from '../src/shared/errors.mts';
import { must } from '../src/shared/exec.mts';
import { lockHolder } from '../src/shared/lock.mts';
import type { RunControls } from '../src/worker/run.mts';
import { type RunRepo, startWorker } from '../src/worker/serve.mts';
import { packageVersion } from '../src/shared/version.mts';
import { type Connection, findWorker } from '../src/shared/worker-client.mts';
import { workerPaths } from '../src/shared/worker-paths.mts';
import { baseGh, idleGh } from './fake-gh.mts';
import { COMMANDS, repository, serveBase, sleep, until, writeConfig } from './helpers.mts';
import { tempDir } from './temp-dir.mts';
import { type Client, connect, fakeRuns } from './worker-harness.mts';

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
  t.after(() => child.kill('SIGKILL'));
  return { child, stdout: () => stdout, stderr: () => stderr, exited };
}

async function killWorker(root: string): Promise<void> {
  const holder = await lockHolder(workerPaths(root).lockPath);
  if (holder !== undefined && holder !== process.pid) {
    try {
      process.kill(holder, 'SIGTERM');
    } catch (error) {
      if (!hasCode(error, 'ESRCH')) {
        throw error;
      }
    }
  }
}

async function fakeWorker(
  t: TestContext,
  root: string,
  runRepo: RunRepo,
  version?: string,
  options: Pick<Parameters<typeof startWorker>[0], 'registry' | 'successorLaunch'> = {},
) {
  const { logPath: _logPath, ...paths } = workerPaths(root);
  const worker = await startWorker({
    root,
    ...paths,
    version: version ?? (await packageVersion()),
    runRepo,
    ...options,
  });
  assert.ok(worker);
  t.after(() => worker.close());
  return worker;
}

function withoutSetupNotes(text: string): string {
  return text
    .replace(/^added .* to .*\/info\/exclude\n/gm, '')
    .replace(/^wrote .*\/\.(claude|agents)\/skills\/.*\n/gm, '')
    .replace(
      /^commands\.testChanged is not set; falling back to commands\.test \(the full test suite\)\n/gm,
      '',
    );
}

const STARTED =
  'the run started in the worker; follow it with `npx -y next-issue@latest logs` and stop it with `npx -y next-issue@latest stop`\n';

test('a user who runs start sees one line that the run started naming logs and stop, nothing on stdout, exit code 0 and the run keep going in the worker', async (t) => {
  const root = await repository(ORIGIN);
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const observer = await connect(t, workerPaths(root).socketPath);
  const started = startCommand(t, root, []);
  assert.equal(await started.exited, 0, started.stderr());
  assert.equal(withoutSetupNotes(started.stderr()), STARTED);
  assert.equal(started.stdout(), '');
  fake.controls().output?.('after start\n');
  await observer.next((value) => value.type === 'output' && value.text === 'after start\n');
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.controls().interrupts.afterIssue(), false);
  fake.finish();
});

test('a user who runs start without commands.testChanged sees one note that the harness falls back to commands.test', async (t) => {
  const root = await repository(ORIGIN);
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const started = startCommand(t, root, []);
  assert.equal(await started.exited, 0, started.stderr());
  const notes = started
    .stderr()
    .split('\n')
    .filter((line) => line.includes('testChanged'));
  assert.deepEqual(notes, [
    'commands.testChanged is not set; falling back to commands.test (the full test suite)',
  ]);
  fake.finish();
});

test('a user who runs start with commands.testChanged sees no fallback note', async (t) => {
  const root = await repository(ORIGIN);
  await writeConfig(root, {
    commands: { ...COMMANDS, testChanged: 'vitest --changed' },
  });
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const started = startCommand(t, root, []);
  assert.equal(await started.exited, 0, started.stderr());
  assert.doesNotMatch(withoutSetupNotes(started.stderr()), /testChanged/);
  assert.equal(withoutSetupNotes(started.stderr()), STARTED);
  fake.finish();
});

async function racingStarts(t: TestContext, root: string, first: string[], second: string[]) {
  const fake = fakeRuns();
  const { socketPath, lockPath } = workerPaths(root);
  const workerSocket = join(dirname(socketPath), 'raced.sock');
  const worker = await startWorker({
    root,
    socketPath: workerSocket,
    lockPath,
    version: await packageVersion(),
    runRepo: fake.runRepo,
  });
  assert.ok(worker);
  t.after(() => worker.close());
  const server = new WebSocketServer({ server: createServer().listen(socketPath) });
  t.after(() => new Promise((resolve) => server.close(() => resolve(undefined))));
  t.after(() => server.options.server?.close());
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
  assert.equal(await firstStart.exited, 0, firstStart.stderr());
  assert.equal(await secondStart.exited, 0, secondStart.stderr());
  assert.equal(withoutSetupNotes(firstStart.stderr()), STARTED);
  assert.equal(
    withoutSetupNotes(secondStart.stderr()),
    await statusLines(await packageVersion(), 'on', 'off'),
  );
  assert.equal(fake.calls.length, 1);
  fake.finish();
});

test('a user who runs start --cli pi at the same time as another start sees that the run has not read its CLI and exit code 1, not that the run started', async (t) => {
  const root = await repository(ORIGIN);
  const { fake, firstStart, secondStart } = await racingStarts(t, root, [], ['--cli', 'pi']);
  assert.equal(await firstStart.exited, 0, firstStart.stderr());
  assert.equal(await secondStart.exited, 1, secondStart.stderr());
  assert.match(secondStart.stderr(), /the run has not read its CLI yet, try again soon/);
  assert.doesNotMatch(secondStart.stderr(), /the run started/);
  assert.equal(fake.calls.length, 1);
  fake.finish();
});

test('a user whose config has no commands runs start and gets exit code 1, an error that names each of the five commands and no run', async (t) => {
  const root = await repository(ORIGIN);
  await writeConfig(root, { commands: undefined });
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const started = startCommand(t, root, []);
  assert.equal(await started.exited, 1);
  assert.match(
    started.stderr(),
    /\.next-issue\/config\.json lacks the commands setup, format, typecheck, lint and test\./,
  );
  assert.equal(fake.calls.length, 0);
});

test('a user whose commands lack lint and test runs start and gets exit code 1, an error that names both and no run', async (t) => {
  const root = await repository(ORIGIN);
  await writeConfig(root, { commands: { setup: 'true', format: 'true', typecheck: 'true' } });
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const started = startCommand(t, root, []);
  assert.equal(await started.exited, 1);
  assert.match(started.stderr(), /lacks the commands lint and test\./);
  assert.equal(fake.calls.length, 0);
});

test('a user whose config holds setupCommand runs start and gets exit code 1, the unknown field error and no run', async (t) => {
  const root = await repository(ORIGIN);
  await writeConfig(root, { setupCommand: 'npm ci' });
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const started = startCommand(t, root, []);
  assert.equal(await started.exited, 1);
  assert.match(started.stderr(), /unknown field: setupCommand/);
  assert.equal(fake.calls.length, 0);
});

async function assertShipped(folder: string, name: string): Promise<void> {
  const files = await readdir(join(SKILLS, name));
  assert.deepEqual((await readdir(folder)).sort(), files.sort());
  for (const file of files) {
    assert.equal(
      await readFile(join(folder, file), 'utf8'),
      await readFile(join(SKILLS, name, file), 'utf8'),
    );
  }
}

async function startWithSkills(t: TestContext, root: string, home: string): Promise<string> {
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const started = startCommand(t, root, [], { ...process.env, HOME: home });
  assert.equal(await started.exited, 0, started.stderr());
  fake.finish();
  return started.stderr();
}

const OUTDATED_ANSWER =
  '---\nname: answer-hand-over\ndescription: Answer a next-issue hand-over.\n---\n\nold\n';

test('a user without Python who runs start reaches the worker, keeps the old skill and sees why the refresh was skipped', async (t) => {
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
  assert.equal(await started.exited, 0, started.stderr());
  assert.equal(fake.calls.length, 1);
  fake.finish();
  assert.ok(started.stderr().includes(`skipped refresh of ${project}: spawn python3 ENOENT`));
  assert.equal(await readFile(join(project, 'SKILL.md'), 'utf8'), OUTDATED_ANSWER);
  assert.deepEqual(await readdir(join(root, '.agents')), ['skills']);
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
    assert.match(stderr, new RegExp(`^updated ${project}$`, 'm'));
    const projectSibling = join(root, sibling, 'skills', 'answer-hand-over');
    await assertShipped(projectSibling, 'answer-hand-over');
    assert.match(stderr, new RegExp(`^wrote ${projectSibling}$`, 'm'));
    assert.deepEqual(await readdir(home), []);
  });
}

test('a user with an unmodified shipped copy from before the ownership marker who runs start gets it replaced with the shipped skill and sees updated with its folder', async (t) => {
  const root = await repository(ORIGIN);
  const home = await tempDir();
  const project = join(root, '.agents', 'skills', 'answer-hand-over');
  await cp(join(SKILLS, 'answer-hand-over'), project, { recursive: true });
  await rm(join(project, OWNERSHIP_MARKER), { force: true });
  const stderr = await startWithSkills(t, root, home);
  await assertShipped(project, 'answer-hand-over');
  assert.match(stderr, new RegExp(`^updated ${project}$`, 'm'));
});

test('a user with next-issue copies of the skills in ~/.claude/skills and ~/.agents/skills, one from before the ownership marker, who runs start gets each copy removed, sees removed with its folder, keeps their other skills and gets the skills in the main worktree', async (t) => {
  const root = await repository(ORIGIN);
  const home = await tempDir();
  const removed: string[] = [];
  for (const parent of ['.claude', '.agents']) {
    for (const name of ['create-issue', 'answer-hand-over']) {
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
    assert.match(stderr, new RegExp(`^removed ${folder}$`, 'm'));
  }
  assert.deepEqual(await readdir(join(home, '.claude', 'skills')), []);
  assert.deepEqual(await readdir(join(home, '.agents', 'skills')), ['mine']);
  for (const parent of ['.claude', '.agents']) {
    for (const name of ['create-issue', 'answer-hand-over']) {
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
  assert.match(stderr, new RegExp(`^removed ${folder}$`, 'm'));
  assert.deepEqual(await readdir(join(home, '.agents', 'skills')), []);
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
  assert.equal(await readFile(skill, 'utf8'), customised);
});

test('a user with neither copy of a skill who runs start gets it installed in .claude/skills and .agents/skills of the main worktree and sees wrote with each folder', async (t) => {
  const root = await repository(ORIGIN);
  const home = await tempDir();
  const stderr = await startWithSkills(t, root, home);
  for (const name of ['create-issue', 'answer-hand-over']) {
    for (const parent of ['.claude', '.agents']) {
      const folder = join(root, parent, 'skills', name);
      await assertShipped(folder, name);
      assert.match(stderr, new RegExp(`^wrote ${folder}$`, 'm'));
    }
  }
  assert.deepEqual(await readdir(home), []);
  const status = await must('git', ['status', '--porcelain', '--untracked-files=all'], {
    cwd: root,
  });
  assert.doesNotMatch(status, /skills/);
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
    assert.deepEqual(await readdir(user), ['SKILL.md']);
    assert.equal(await readFile(join(user, 'SKILL.md'), 'utf8'), mine);
    assert.match(stderr, new RegExp(`^kept ${user}: edited or not a known next-issue copy$`, 'm'));
    assert.doesNotMatch(stderr, /^(updated|removed) /m);
    assert.deepEqual(await readdir(home), [own]);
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
    for (const name of ['create-issue', 'answer-hand-over']) {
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
      assert.deepEqual((await readdir(folder)).sort(), ['SKILL.md', 'team.md']);
      assert.equal(await readFile(join(folder, 'SKILL.md'), 'utf8'), skill);
      assert.equal(await readFile(join(folder, 'team.md'), 'utf8'), 'team notes\n');
      const reason =
        scope === 'user' ? 'edited or not a known next-issue copy' : 'not a next-issue skill';
      assert.match(stderr, new RegExp(`^kept ${folder}: ${reason}$`, 'm'));
    }
    assert.doesNotMatch(stderr, /^updated /m);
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
  assert.equal(await started.exited, 0, started.stderr());
  fake.finish();
  assert.match(started.stderr(), /commit and push the removal/);
  assert.equal(fake.calls.length, 1);
  assert.equal(await must('git', ['rev-parse', 'HEAD'], { cwd: root }), head);
  assert.equal(await must('git', ['rev-parse', 'HEAD'], { cwd: origin }), pushed);
  assert.equal(await must('git', ['ls-files', '--', '.claude/skills'], { cwd: root }), '');
  await assertShipped(project, 'answer-hand-over');
  const staged = await must('git', ['diff', '--cached', '--name-status'], { cwd: root });
  assert.deepEqual(
    staged.split('\n').sort(),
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
  assert.equal(await started.exited, 1, started.stderr());
  assert.equal(fake.calls.length, 0);
  assert.deepEqual(await gitState(root), before);
  assert.equal(await readFile(join(project, 'SKILL.md'), 'utf8'), skill);
});

test('a user who runs start in a terminal in a repository that tracks a next-issue skill and closes stdin at the question sees exit code 1, an error that says no answer came, no run, and the index and the skill folder as they were', async (t) => {
  const { root, project } = await trackingSkills();
  const home = await tempDir();
  const before = await gitState(root);
  const skill = await readFile(join(project, 'SKILL.md'), 'utf8');
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const started = startInTerminal(t, root, '', home);
  assert.equal(await started.exited, 1, started.stderr());
  assert.match(started.stderr(), /stdin closed before an answer/);
  assert.equal(fake.calls.length, 0);
  assert.deepEqual(await gitState(root), before);
  assert.equal(await readFile(join(project, 'SKILL.md'), 'utf8'), skill);
});

test('a user who runs start with no terminal in a repository that tracks a next-issue skill sees exit code 1, the command to untrack the skill folders and no commit or push command, and nothing changed', async (t) => {
  const { root, project } = await trackingSkills();
  const home = await tempDir();
  const before = await gitState(root);
  const skill = await readFile(join(project, 'SKILL.md'), 'utf8');
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const started = startCommand(t, root, [], { ...process.env, HOME: home });
  assert.equal(await started.exited, 1, started.stderr());
  assert.equal(fake.calls.length, 0);
  assert.match(started.stderr(), /`git rm -r --cached -- \.claude\/skills\/answer-hand-over\/`/);
  assert.doesNotMatch(started.stderr(), /git commit|git push/);
  assert.deepEqual(await gitState(root), before);
  assert.equal(await readFile(join(project, 'SKILL.md'), 'utf8'), skill);
});

test('a user who runs start in a terminal in a repository that tracks a next-issue skill in .agents/skills and answers yes is asked to untrack .agents/skills/answer-hand-over/, gets it untracked and the run started', async (t) => {
  const { root } = await trackingSkills('.agents');
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const started = startInTerminal(t, root, 'y\n', await tempDir());
  assert.equal(await started.exited, 0, started.stderr());
  fake.finish();
  assert.equal(fake.calls.length, 1);
  assert.match(
    started.stderr(),
    /git tracks the next-issue skills in \.agents\/skills\/answer-hand-over\/\. Untrack them\?/,
  );
  assert.equal(await must('git', ['ls-files', '--', '.agents/skills'], { cwd: root }), '');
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
  assert.equal(await started.exited, 0, started.stderr());
  fake.finish();
  assert.equal(fake.calls.length, 1);
  assert.equal(await must('git', ['rev-parse', 'HEAD'], { cwd: root }), head);
  assert.equal(await must('git', ['rev-parse', 'HEAD'], { cwd: origin }), head);
  assert.equal(await must('git', ['ls-files', '--', '.claude/skills'], { cwd: root }), '');
  assert.equal(
    await must('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: root }),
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
  assert.equal(await started.exited, 0, started.stderr());
  fake.finish();
  assert.equal(fake.calls.length, 1);
  assert.match(started.stderr(), / untracked \.claude\/skills\/answer-hand-over\/$/m);
  await assert.rejects(must('git', ['rev-parse', '--verify', '-q', 'HEAD'], { cwd: root }));
  assert.equal(await must('git', ['ls-files', '--', '.claude/skills'], { cwd: root }), '');
  assert.equal(await must('git', ['diff', '--cached', '--name-only'], { cwd: root }), 'notes.md');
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
    assert.equal(await started.exited, 0, started.stderr());
    fake.finish();
    assert.equal(fake.calls.length, 1);
    assert.doesNotMatch(started.stderr(), /untrack/);
    assert.match(started.stderr(), new RegExp(`^kept ${folder}: not a next-issue skill$`, 'm'));
    assert.equal(await must('git', ['rev-parse', 'HEAD'], { cwd: root }), head);
    assert.equal(
      await must('git', ['ls-files', '--', '.claude/skills'], { cwd: root }),
      '.claude/skills/create-issue/SKILL.md',
    );
    assert.equal(await readFile(join(folder, 'SKILL.md'), 'utf8'), own);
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
  assert.equal(await started.exited, 0, started.stderr());
  fake.finish();
  assert.equal(fake.calls.length, 1);
  assert.doesNotMatch(started.stderr(), /untrack/);
  assert.match(started.stderr(), new RegExp(`^kept ${folder}: not a next-issue skill$`, 'm'));
  assert.equal(await must('git', ['rev-parse', 'HEAD'], { cwd: root }), head);
  assert.equal(
    await must('git', ['ls-files', '--', '.claude/skills'], { cwd: root }),
    '.claude/skills/answer-hand-over/SKILL.md\n.claude/skills/answer-hand-over/team.md',
  );
  assert.equal(await readFile(join(folder, 'SKILL.md'), 'utf8'), own);
  assert.equal(await readFile(join(folder, 'team.md'), 'utf8'), 'team notes\n');
});

test('a user who runs start in a terminal in a repository that tracks no next-issue skill sees no question and the run started', async (t) => {
  const root = await repository(ORIGIN);
  const home = await tempDir();
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const started = startInTerminal(t, root, '', home);
  assert.equal(await started.exited, 0, started.stderr());
  fake.finish();
  assert.doesNotMatch(started.stderr(), /untrack/);
  assert.equal(fake.calls.length, 1);
});

async function shippedInEveryFolder(root: string): Promise<string[]> {
  const folders = [];
  for (const parent of ['.claude', '.agents']) {
    for (const name of ['create-issue', 'answer-hand-over']) {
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
  assert.deepEqual(after, before);
  assert.doesNotMatch(withoutSetupNotes(stderr), /skills\//);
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
  assert.deepEqual(after, before);
  assert.doesNotMatch(withoutSetupNotes(stderr), /skills\//);
});

test('a user who runs start with no flags sees start exit with 0 and the run wait for new issues in the worker after a pass instead of ending', async (t) => {
  const root = await repository(ORIGIN);
  t.after(() => killWorker(root));
  const started = startCommand(t, root, [], await idleGh(t));
  assert.equal(await started.exited, 0, started.stderr());
  const log = workerPaths(root).logPath;
  await until(() => / watch\.wait /.test(readFileSync(log, 'utf8')), 'the wait after the pass');
});

test('a user who runs start with --hunt on and --watch off sees an error that hunting needs watching and exit code 1', async (t) => {
  const root = await repository(ORIGIN);
  const started = startCommand(t, root, ['--hunt', 'on', '--watch', 'off']);
  assert.equal(await started.exited, 1);
  assert.match(
    started.stderr(),
    /hunting needs watching: `--hunt on` does not go with `--watch off`/,
  );
});

test('a user who runs start with --watch and no value or another value sees an error and exit code 1', async (t) => {
  const root = await repository(ORIGIN);
  for (const args of [['--watch'], ['--watch', 'yes']]) {
    const started = startCommand(t, root, args);
    assert.equal(await started.exited, 1);
    assert.match(started.stderr(), /`--watch` takes `on` or `off`/);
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
    assert.equal(await switched.exited, 0, switched.stderr());
    assert.equal(switched.stdout(), printed);
    assert.equal(fake.controls().watching?.on(), watching);
    assert.equal(fake.controls().hunting?.on(), hunting);
  }
  fake.finish();
});

test('a user who runs watch on or hunt on while the run is stopping sees the run is stopping and exit code 1, even when a step broadcast comes before the refusal', async (t) => {
  const root = await repository(ORIGIN);
  const { socketPath } = workerPaths(root);
  await mkdir(dirname(socketPath), { recursive: true });
  const progress = { status: 'stopping', watching: true, hunting: true, issues: [] };
  const server = new WebSocketServer({ server: createServer().listen(socketPath) });
  t.after(() => new Promise((resolve) => server.close(() => resolve(undefined))));
  t.after(() => server.options.server?.close());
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
    assert.equal(await switched.exited, 1);
    assert.equal(switched.stdout(), '');
    assert.match(switched.stderr(), /the run is stopping/);
  }
});

test('a user whose worker answers with a malformed runs message before the real one still gets the real run', async (t) => {
  const root = await repository(ORIGIN);
  const { socketPath } = workerPaths(root);
  await mkdir(dirname(socketPath), { recursive: true });
  const progress = { status: 'stopping', watching: true, hunting: true, issues: [] };
  const server = new WebSocketServer({ server: createServer().listen(socketPath) });
  t.after(() => new Promise((resolve) => server.close(() => resolve(undefined))));
  t.after(() => server.options.server?.close());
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
  assert.equal(await switched.exited, 1);
  assert.equal(switched.stdout(), '');
  assert.match(switched.stderr(), /the run is stopping/);
});

test('a user who runs watch or hunt with no worker or no run going sees that no run is going, exit code 0 and no worker started', async (t) => {
  const root = await repository(ORIGIN);
  for (const argv of [
    ['watch', 'on'],
    ['hunt', 'off'],
  ]) {
    const switched = cliCommand(t, root, argv);
    assert.equal(await switched.exited, 0);
    assert.equal(switched.stdout(), 'no run is going in this repository\n');
  }
  await assert.rejects(readFile(workerPaths(root).logPath, 'utf8'));
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const switched = cliCommand(t, root, ['watch', 'off']);
  assert.equal(await switched.exited, 0);
  assert.equal(switched.stdout(), 'no run is going in this repository\n');
  assert.equal(fake.calls.length, 0);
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
  assert.equal(await stopped.exited, 0, stopped.stderr());
  assert.equal(stopped.stdout(), 'the run stopped\n');
  assert.equal(await slept, false);
  fake.finish();
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'stopped');
});

test('a user who runs stop while the run is between steps of a pass with no issue held and no hunt going sees that the run is stopping and exit code 0', async (t) => {
  const root = await repository(ORIGIN);
  const { fake } = await runningInWorker(t, root);
  const stopped = cliCommand(t, root, ['stop']);
  assert.equal(await stopped.exited, 0, stopped.stderr());
  assert.equal(stopped.stdout(), 'the run is stopping\n');
  fake.finish();
});

test('a user who runs stop while the run holds issues sees that the run will stop after each of them, exit code 0 at once, and the worker go on with no signal', async (t) => {
  const root = await repository(ORIGIN);
  const { fake, other } = await runningInWorker(t, root);
  await runIssues(other, root, fake.controls(), [12, 15, 16]);
  const stopped = cliCommand(t, root, ['stop']);
  assert.equal(await stopped.exited, 0, stopped.stderr());
  assert.equal(stopped.stdout(), 'the run will stop after #12, #15 and #16\n');
  assert.equal(fake.controls().interrupts.afterIssue(), true);
  assert.equal(fake.controls().interrupts.afterRound(), false);
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'stopping');
  fake.finish();
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'stopped');
});

test('a user who runs stop while a hunt is going and no issue runs sees that the run will stop after its current hunt and exit code 0', async (t) => {
  const root = await repository(ORIGIN);
  const { fake } = await runningInWorker(t, root);
  fake.controls().onHunter!(() => true);
  const stopped = cliCommand(t, root, ['stop']);
  assert.equal(await stopped.exited, 0, stopped.stderr());
  assert.equal(stopped.stdout(), 'the run will stop after its current hunt\n');
  fake.finish();
});

test('a user who runs stop while the run holds issues and a hunt is going sees that the run will stop after them and its current hunt and exit code 0', async (t) => {
  const root = await repository(ORIGIN);
  const { fake, other } = await runningInWorker(t, root);
  await runIssues(other, root, fake.controls(), [12, 15]);
  fake.controls().onHunter!(() => true);
  const stopped = cliCommand(t, root, ['stop']);
  assert.equal(await stopped.exited, 0, stopped.stderr());
  assert.equal(stopped.stdout(), 'the run will stop after #12, #15 and its current hunt\n');
  fake.finish();
});

test('a user who runs stop with a worker that sends no stopping reply sees that the run will stop after its current issues and exit code 0', async (t) => {
  const root = await repository(ORIGIN);
  const { socketPath } = workerPaths(root);
  await mkdir(dirname(socketPath), { recursive: true });
  const progress = { status: 'running', watching: true, hunting: false, issues: [] };
  const server = new WebSocketServer({ server: createServer().listen(socketPath) });
  t.after(() => new Promise((resolve) => server.close(() => resolve(undefined))));
  t.after(() => server.options.server?.close());
  const received: unknown[] = [];
  server.on('connection', (socket) => {
    socket.send(JSON.stringify({ type: 'hello', version: '0.0.0-old' }));
    socket.send(JSON.stringify({ type: 'runs', runs: { [root]: progress } }));
    socket.on('message', (data) => received.push(JSON.parse(String(data))));
  });
  const stopped = cliCommand(t, root, ['stop']);
  assert.equal(await stopped.exited, 0, stopped.stderr());
  assert.equal(stopped.stdout(), 'the run will stop after its current issues\n');
  assert.equal(received.length, 1);
  assert.deepEqual(
    { ...(received[0] as object), id: undefined },
    {
      type: 'stop',
      root,
      after: 'issue',
      id: undefined,
    },
  );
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
  t.after(() => new Promise((resolve) => server.close(() => resolve(undefined))));
  t.after(() => server.options.server?.close());
  server.on('connection', (socket) => {
    socket.send(JSON.stringify({ type: 'hello', version: '0.0.0-old' }));
    socket.send(JSON.stringify({ type: 'runs', runs: { [root]: progress } }));
    socket.on('message', () => socket.send(JSON.stringify({ type: 'end', root, code: 0 })));
  });
  const stopped = cliCommand(t, root, ['stop']);
  assert.equal(await stopped.exited, 0, stopped.stderr());
  assert.equal(stopped.stdout(), 'the run stopped\n');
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
  t.after(() => new Promise((resolve) => server.close(() => resolve(undefined))));
  t.after(() => server.options.server?.close());
  server.on('connection', (socket) => {
    socket.send(JSON.stringify({ type: 'hello', version: '0.0.0-old' }));
    socket.send(JSON.stringify({ type: 'runs', runs: { [root]: progress } }));
    socket.on('message', () => socket.close());
  });
  const stopped = cliCommand(t, root, ['stop']);
  assert.equal(await stopped.exited, 0, stopped.stderr());
  assert.equal(stopped.stdout(), 'the run stopped\n');
});

test('a user who runs stop with a worker that refuses it sees the refusal on stderr and exit code 1', async (t) => {
  const root = await repository(ORIGIN);
  const { socketPath } = workerPaths(root);
  await mkdir(dirname(socketPath), { recursive: true });
  const progress = { status: 'running', watching: true, hunting: false, issues: [] };
  const server = new WebSocketServer({ server: createServer().listen(socketPath) });
  t.after(() => new Promise((resolve) => server.close(() => resolve(undefined))));
  t.after(() => server.options.server?.close());
  server.on('connection', (socket) => {
    socket.send(JSON.stringify({ type: 'hello', version: '0.0.0-old' }));
    socket.send(JSON.stringify({ type: 'runs', runs: { [root]: progress } }));
    socket.on('message', (data) => {
      const { id } = JSON.parse(String(data)) as { id: string };
      socket.send(JSON.stringify({ type: 'error', root, message: 'the worker is stopping', id }));
    });
  });
  const stopped = cliCommand(t, root, ['stop']);
  assert.equal(await stopped.exited, 1);
  assert.equal(stopped.stdout(), '');
  assert.equal(stopped.stderr(), 'the worker is stopping\n');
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
  assert.equal(await stopped.exited, 0, stopped.stderr());
  assert.equal(stopped.stdout(), 'the run is stopping already\n');
  assert.equal(fake.controls().interrupts.afterRound(), true);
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
  assert.equal(await stopped.exited, 0, stopped.stderr());
  assert.equal(stopped.stdout(), 'the run will stop after #7 and not start again\n');
  const dropped = await other.next(
    (value) => value.type === 'runs' && value.runs[root]?.upgrade === undefined,
  );
  assert.equal(dropped.type === 'runs' && dropped.runs[root]!.status, 'stopping');
  fake.finish();
});

test('a user who runs stop with no worker or no run going sees that no run is going, exit code 0 and no worker started', async (t) => {
  const root = await repository(ORIGIN);
  const alone = cliCommand(t, root, ['stop']);
  assert.equal(await alone.exited, 0);
  assert.equal(alone.stdout(), 'no run is going in this repository\n');
  await assert.rejects(readFile(workerPaths(root).logPath, 'utf8'));
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const idle = cliCommand(t, root, ['stop']);
  assert.equal(await idle.exited, 0);
  assert.equal(idle.stdout(), 'no run is going in this repository\n');
  assert.equal(fake.calls.length, 0);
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
  assert.equal(await status.exited, 0, status.stderr());
  assert.equal(
    status.stdout(),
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
  assert.equal(controls.interrupts.afterIssue(), false);
  assert.equal(controls.hunting?.on(), true);
  assert.equal(controls.watching?.on(), true);
  fake.finish();
});

test('a user who runs status before a run started without --cli reads its config sees no cli line, and the agent CLI of the config once the run reads it', async (t) => {
  const root = await repository(ORIGIN);
  const { fake, other } = await goingRun(t, root);
  const status = async (): Promise<string> => {
    const shown = cliCommand(t, root, ['status']);
    assert.equal(await shown.exited, 0, shown.stderr());
    return shown.stdout().split('\n').slice(0, 3).join('\n');
  };
  const version = await packageVersion();
  assert.equal(await status(), `client: ${version}\nworker: ${version}\nstate: running`);
  fake.controls().onEvent!({
    kind: 'run.start',
    cli: 'claude',
    log: join(root, 'run.jsonl'),
    runId: 'r',
  });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.cli === 'claude');
  assert.equal(await status(), `client: ${version}\nworker: ${version}\ncli: claude`);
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
  assert.deepEqual(runs.type === 'runs' && runs.runs[root]?.waiting, [612, 640]);
  const status = cliCommand(t, root, ['status']);
  assert.equal(await status.exited, 0, status.stderr());
  assert.equal(
    status.stdout(),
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
    assert.equal(await status.exited, 0, status.stderr());
    return status.stdout().split('\n').slice(5).join('\n');
  };
  const read = async (waiting: number[] | undefined): Promise<void> => {
    controls.onEvent!({ kind: 'issues', open: 2, ...(waiting === undefined ? {} : { waiting }) });
    await other.next(
      (value) =>
        value.type === 'runs' && value.runs[root]?.waiting?.length === (waiting ?? []).length,
    );
  };
  assert.equal(await statusLines(), 'issues: none, looking for one\n');
  await read(undefined);
  assert.equal(await statusLines(), 'issues: none, looking for one\n');
  await read([612, 640]);
  assert.equal(
    await statusLines(),
    'waiting for a person: #612, #640\nissues: none, looking for one\n',
  );
  await read([640]);
  assert.equal(await statusLines(), 'waiting for a person: #640\nissues: none, looking for one\n');
  await read(undefined);
  assert.equal(await statusLines(), 'issues: none, looking for one\n');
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
    assert.equal(await status.exited, 0, status.stderr());
    return status.stdout().split('\n').slice(5).join('\n');
  };
  assert.equal(await statusLine(), 'issues: none, looking for one\n');
  controls.onEvent!({ kind: 'issue.start', issue: 636 });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.issues.length === 1);
  assert.equal(await statusLine(), 'issues:\n  #636 starting\n');
  controls.onEvent!({ kind: 'issue.end', issue: 636 });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.issues.length === 0);
  assert.equal(await statusLine(), 'issues: none, looking for one\n');
  const ago = new Date(Date.now() - 61_000).toISOString();
  controls.onEvent!({ kind: 'watch.wait', minutes: 3, ts: ago });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.looking === false);
  assert.equal(await statusLine(), 'issues: none, next look in 2 minutes\n');
  controls.onEvent!({ kind: 'watch.wait', minutes: 1, ts: new Date().toISOString() });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.nextLook !== undefined);
  assert.equal(await statusLine(), 'issues: none, next look in 1 minute\n');
  controls.onEvent!({ kind: 'watch.wake' });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.looking === true);
  assert.equal(await statusLine(), 'issues: none, looking for one\n');
  fake.finish();
});

test('a user who runs status while a hunt runs sees "hunting: on (hunting now)" and no "hunting for bugs" line, and "hunting: on" once the hunt ends', async (t) => {
  const root = await repository(ORIGIN);
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const other = await connect(t, workerPaths(root).socketPath);
  other.send({ type: 'start', root, args: ['--hunt', 'on'] });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'running');
  const controls = fake.controls();
  const statusLines = async (): Promise<string> => {
    const status = cliCommand(t, root, ['status']);
    assert.equal(await status.exited, 0, status.stderr());
    return status.stdout().split('\n').slice(4).join('\n');
  };
  assert.equal(await statusLines(), 'hunting: on\nissues: none, looking for one\n');
  controls.onEvent!({ kind: 'hunt.start' });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.hunt === true);
  assert.equal(await statusLines(), 'hunting: on (hunting now)\nissues: none, looking for one\n');
  controls.onEvent!({ kind: 'issue.start', issue: 654 });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.issues.length === 1);
  assert.equal(await statusLines(), 'hunting: on (hunting now)\nissues:\n  #654 starting\n');
  controls.onEvent!({ kind: 'hunt.end' });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.hunt === undefined);
  assert.equal(await statusLines(), 'hunting: on\nissues:\n  #654 starting\n');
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
  assert.equal(await status.exited, 0, status.stderr());
  assert.equal(
    status.stdout(),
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
  assert.deepEqual(updated.type === 'runs' && updated.runs[root]?.upgrade, {
    from: '0.0.0-old',
    to: version,
    resumes: true,
  });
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
  assert.equal(await status.exited, 0, status.stderr());
  assert.equal(
    status.stdout(),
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
  assert.equal(await alone.exited, 0);
  assert.equal(alone.stdout(), 'no run is going in this repository\n');
  await assert.rejects(readFile(workerPaths(root).logPath, 'utf8'));
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const idle = cliCommand(t, root, ['status']);
  assert.equal(await idle.exited, 0);
  assert.equal(idle.stdout(), 'no run is going in this repository\n');
  assert.equal(fake.calls.length, 0);
});

test('a user who runs watch or hunt with no value or another value sees an error and exit code 1', async (t) => {
  const root = await repository(ORIGIN);
  for (const argv of [['watch'], ['hunt', 'yes']]) {
    const switched = cliCommand(t, root, argv);
    assert.equal(await switched.exited, 1);
    assert.match(switched.stderr(), new RegExp(`\`${argv[0]}\` takes \`on\` or \`off\``));
  }
});

test('a user who runs start with no worker sees a worker start in the background with its output in .next-issue/worker.log, the started line and exit code 0', async (t) => {
  const root = await repository(ORIGIN);
  const started = startCommand(t, root, []);
  assert.equal(await started.exited, 0, started.stderr());
  assert.equal(withoutSetupNotes(started.stderr()), STARTED);
  const log = await readFile(workerPaths(root).logPath, 'utf8');
  assert.match(log, /^\d\d:\d\d:\d\d worker\.start version=\S+ pid=\d+ socket=.*worker\.sock$/m);
  assert.doesNotMatch(log, /listening/);
});

test('a user who runs start while an idle worker is alive sees the run go in that worker, the started line and nothing on stdout', async (t) => {
  const root = await repository(ORIGIN);
  const env = await idleGh(t);
  const worker = spawn(process.execPath, [CLI, 'serve'], { cwd: root, env });
  t.after(() => worker.kill('SIGKILL'));
  let workerOutput = '';
  worker.stderr.on('data', (chunk) => (workerOutput += chunk));
  await until(() => workerOutput.includes('worker.start'), 'the worker to listen');
  const started = startCommand(t, root, ['--watch', 'off'], env);
  assert.equal(await started.exited, 0);
  await until(() => / run\.start /.test(workerOutput), 'the run to start in the worker');
  assert.equal(withoutSetupNotes(started.stderr()), STARTED);
  assert.equal(started.stdout(), '');
});

test('a user who runs start while an older idle worker is alive sees it close and the run go in a new worker', async (t) => {
  const root = await repository(ORIGIN);
  const fake = fakeRuns();
  const older = await fakeWorker(t, root, fake.runRepo, '0.0.0-old');
  const started = startCommand(t, root, []);
  await older.closed;
  assert.equal(await started.exited, 0, started.stderr());
  assert.equal(withoutSetupNotes(started.stderr()), STARTED);
  assert.equal(fake.calls.length, 0);
});

test('a user who runs start while an older worker has a watch run going sees the status with the coming update and exit code 0, and the run go on in the newer worker with the hunting start switched on', async (t) => {
  const root = await repository(ORIGIN);
  await idleGh(t);
  t.after(() => killWorker(root));
  const fake = fakeRuns();
  const older = await fakeWorker(t, root, fake.runRepo, '0.0.0-old');
  const other = await connect(t, workerPaths(root).socketPath);
  other.send({ type: 'start', root, args: ['--watch', 'on'] });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'running');
  const started = startCommand(t, root, ['--hunt', 'on']);
  assert.equal(await started.exited, 0, started.stderr());
  const version = await packageVersion();
  assert.equal(
    withoutSetupNotes(started.stderr()),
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
  assert.equal(fake.calls.length, 1);
  fake.finish();
  await older.closed;
  let newer: Connection | undefined;
  while (newer?.runs[root] === undefined) {
    newer?.close();
    await sleep(50);
    newer = await findWorker(root);
  }
  t.after(() => newer.close());
  assert.equal(newer.version, version);
  assert.equal(newer.runs[root]?.watching, true);
  assert.equal(newer.runs[root]?.hunting, true);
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
  assert.equal(await started.exited, 0, started.stderr());
  assert.equal(
    withoutSetupNotes(started.stderr()),
    await statusLines(await packageVersion(), 'on', 'on'),
  );
  assert.equal(started.stdout(), '');
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.controls().interrupts.afterIssue(), false);
  assert.equal(fake.controls().hunting?.on(), true);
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
    assert.equal(await started.exited, 0, started.stderr());
    assert.equal(
      withoutSetupNotes(started.stderr()),
      await statusLines(await packageVersion(), watchingText, huntingText),
    );
    assert.equal(fake.controls().watching?.on(), watching);
    assert.equal(fake.controls().hunting?.on(), hunting);
  }
  assert.equal(fake.calls.length, 1);
  fake.finish();
});

test('a user who runs start after a stop sees start fail with exit code 1 and the stop go on', async (t) => {
  for (const after of ['issue', 'round', 'now'] as const) {
    const root = await repository(ORIGIN);
    const { fake, other } = await goingRun(t, root);
    other.send({ type: 'stop', root, after });
    await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'stopping');
    const started = startCommand(t, root, ['--hunt', 'on']);
    assert.equal(await started.exited, 1);
    assert.match(started.stderr(), /^the run is stopping$/m);
    assert.equal(fake.controls().interrupts.afterIssue(), true);
    assert.equal(fake.controls().interrupts.afterRound(), after !== 'issue');
    assert.equal(fake.controls().hunting?.on(), false);
    assert.equal(fake.calls.length, 1);
    fake.finish();
  }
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
  assert.equal(await started.exited, 1);
  assert.match(started.stderr(), /^the run is stopping$/m);
  assert.equal(fake.controls().watching?.on(), true);
  assert.equal(fake.controls().interrupts.afterRound(), true);
  fake.finish();
});

async function olderStartWorker(t: TestContext, root: string, watching: boolean) {
  const { socketPath } = workerPaths(root);
  await mkdir(dirname(socketPath), { recursive: true });
  const progress = { status: 'running', watching, hunting: false, issues: [] };
  const server = new WebSocketServer({ server: createServer().listen(socketPath) });
  t.after(() => new Promise((resolve) => server.close(() => resolve(undefined))));
  t.after(() => server.options.server?.close());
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
  assert.equal(await started.exited, 1, withoutSetupNotes(started.stderr()));
  assert.match(
    started.stderr(),
    /cannot switch the hunt severity\. Stop the run, then start it again/,
  );
  assert.equal(progress.watching, false);
  assert.equal(progress.hunting, false);
});

test('a user who runs start --hunt on while a worker older than request ids has a run going sees the run switch hunting on, the status and exit code 0', async (t) => {
  const root = await repository(ORIGIN);
  await olderStartWorker(t, root, true);
  const started = startCommand(t, root, ['--hunt', 'on']);
  assert.equal(await started.exited, 0, started.stderr());
  assert.equal(
    withoutSetupNotes(started.stderr()),
    await statusLines('0.0.0-old', 'on', 'on', 'issues: none'),
  );
});

test('a user who runs start --watch off while an older worker refuses the start as going and never answers the watch switch sees the worker did not answer and exit code 1 within about 5 seconds', async (t) => {
  const root = await repository(ORIGIN);
  const { socketPath } = workerPaths(root);
  await mkdir(dirname(socketPath), { recursive: true });
  const progress = { status: 'running', watching: true, hunting: false, issues: [] };
  const server = new WebSocketServer({ server: createServer().listen(socketPath) });
  t.after(() => new Promise((resolve) => server.close(() => resolve(undefined))));
  t.after(() => server.options.server?.close());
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
  assert.equal(await started.exited, 1);
  assert.match(started.stderr(), /^the next-issue worker did not answer$/m);
  assert.ok(Date.now() - startedAt < 15_000);
});

async function olderToggleWorker(t: TestContext, root: string, answers: boolean): Promise<void> {
  const { socketPath } = workerPaths(root);
  await mkdir(dirname(socketPath), { recursive: true });
  const progress = { status: 'running', watching: true, hunting: false, issues: [] };
  const server = new WebSocketServer({ server: createServer().listen(socketPath) });
  t.after(() => new Promise((resolve) => server.close(() => resolve(undefined))));
  t.after(() => server.options.server?.close());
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
    assert.equal(await switched.exited, 0, switched.stderr());
    assert.equal(switched.stdout(), printed);
  }
});

test('a user who runs hunt on while an older worker never answers the switch sees the worker did not answer and exit code 1', async (t) => {
  const root = await repository(ORIGIN);
  await olderToggleWorker(t, root, false);
  const switched = cliCommand(t, root, ['hunt', 'on']);
  assert.equal(await switched.exited, 1);
  assert.equal(switched.stdout(), '');
  assert.match(switched.stderr(), /^the next-issue worker did not answer$/m);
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
  assert.equal(await stopped.exited, 0, stopped.stderr());
  assert.equal(stopped.stdout(), 'the run is stopping and will not start again\n');
  fake.finish();
});

test('a user who runs start --cli pi gets the run started with the CLI pi', async (t) => {
  const root = await repository(ORIGIN);
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const started = startCommand(t, root, ['--cli', 'pi']);
  assert.equal(await started.exited, 0, started.stderr());
  assert.equal(fake.calls[0]?.args.cli, 'pi');
  fake.finish();
});

test('a user who runs start with --cli and no value or another value sees an error and exit code 1', async (t) => {
  const root = await repository(ORIGIN);
  for (const args of [['--cli'], ['--cli', 'gemini'], ['--cli', 'agy']]) {
    const started = startCommand(t, root, args);
    assert.equal(await started.exited, 1);
    assert.match(started.stderr(), /`--cli` takes `pi`, `claude` or `codex`/);
  }
});

test('a user who runs start --cli claude while a run with the CLI pi runs no issue sees exit code 0, cli: claude and no next cli line in the status, the next claims on claude and the config file unchanged', async (t) => {
  const root = await repository(ORIGIN);
  const configPath = join(root, '.next-issue', 'config.json');
  const config = await readFile(configPath, 'utf8');
  const { fake } = await goingRun(t, root, ['--cli', 'pi']);
  const started = startCommand(t, root, ['--cli', 'claude', '--watch', 'off']);
  assert.equal(await started.exited, 0, started.stderr());
  assert.doesNotMatch(started.stderr(), /the run uses the CLI/);
  assert.match(started.stderr(), /^cli: claude\nstate: running\n/m);
  assert.equal(fake.controls().claimCli?.(), 'claude');
  assert.equal(fake.controls().watching.on(), false);
  assert.equal(fake.calls.length, 1);
  assert.equal(await readFile(configPath, 'utf8'), config);
  fake.finish();
});

test('a user who runs start --cli claude while an issue and a hunt run with the CLI pi sees cli: pi and next cli: claude in the status until both end, then cli: claude while an issue claimed after the switch runs', async (t) => {
  const root = await repository(ORIGIN);
  const { fake } = await goingRun(t, root, ['--cli', 'pi', '--hunt', 'on']);
  const controls = fake.controls();
  const status = async (): Promise<string> => {
    const shown = cliCommand(t, root, ['status']);
    assert.equal(await shown.exited, 0, shown.stderr());
    return shown.stdout().split('\n').slice(2, 4).join('\n');
  };
  controls.onEvent!({ kind: 'issue.start', issue: 624 });
  controls.onEvent!({ kind: 'hunt.start' });
  const started = startCommand(t, root, ['--cli', 'claude']);
  assert.equal(await started.exited, 0, started.stderr());
  assert.match(started.stderr(), /^cli: pi\nnext cli: claude\nstate: running\n/m);
  assert.equal(controls.claimCli?.(), 'claude');
  controls.onEvent!({ kind: 'issue.start', issue: 625 });
  controls.onEvent!({ kind: 'issue.end', issue: 624 });
  assert.equal(await status(), 'cli: pi\nnext cli: claude');
  controls.onEvent!({ kind: 'hunt.end' });
  assert.equal(await status(), 'cli: claude\nstate: running');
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
    assert.equal(await started.exited, 0, started.stderr());
    assert.equal(withoutSetupNotes(started.stderr()).split('\n').slice(3, 5).join('\n'), lines);
    assert.equal(fake.controls().claimCli?.(), cli);
  }
  fake.finish();
});

test('a user who runs start --cli codex while an issue on pi and an issue on claude run sees cli: pi, then cli: claude after the pi issue ends, with next cli: codex until the claude issue ends', async (t) => {
  const root = await repository(ORIGIN);
  const { fake } = await goingRun(t, root, ['--cli', 'pi']);
  const controls = fake.controls();
  const status = async (): Promise<string> => {
    const shown = cliCommand(t, root, ['status']);
    assert.equal(await shown.exited, 0, shown.stderr());
    return shown.stdout().split('\n').slice(2, 4).join('\n');
  };
  controls.onEvent!({ kind: 'issue.start', issue: 1 });
  const toClaude = startCommand(t, root, ['--cli', 'claude']);
  assert.equal(await toClaude.exited, 0, toClaude.stderr());
  controls.onEvent!({ kind: 'issue.start', issue: 2 });
  const toCodex = startCommand(t, root, ['--cli', 'codex']);
  assert.equal(await toCodex.exited, 0, toCodex.stderr());
  assert.equal(await status(), 'cli: pi\nnext cli: codex');
  controls.onEvent!({ kind: 'issue.end', issue: 1 });
  assert.equal(await status(), 'cli: claude\nnext cli: codex');
  controls.onEvent!({ kind: 'issue.end', issue: 2 });
  assert.equal(await status(), 'cli: codex\nstate: running');
  fake.finish();
});

test('a user who switches pi to claude to codex and back to pi while an issue on claude runs sees cli: claude and next cli: pi until the claude issue ends', async (t) => {
  const root = await repository(ORIGIN);
  const { fake } = await goingRun(t, root, ['--cli', 'pi']);
  const controls = fake.controls();
  const status = async (): Promise<string> => {
    const shown = cliCommand(t, root, ['status']);
    assert.equal(await shown.exited, 0, shown.stderr());
    return shown.stdout().split('\n').slice(2, 4).join('\n');
  };
  controls.onEvent!({ kind: 'issue.start', issue: 1 });
  for (const cli of ['claude', 'codex', 'pi']) {
    const switched = startCommand(t, root, ['--cli', cli]);
    assert.equal(await switched.exited, 0, switched.stderr());
    if (cli === 'claude') {
      controls.onEvent!({ kind: 'issue.start', issue: 2 });
    }
  }
  assert.equal(controls.claimCli?.(), 'pi');
  assert.equal(await status(), 'cli: claude\nnext cli: pi');
  controls.onEvent!({ kind: 'issue.end', issue: 2 });
  assert.equal(await status(), 'cli: pi\nstate: running');
  fake.finish();
});

test('a user who runs start --cli claude after a stop of a run with the CLI pi sees the run is stopping and exit code 1, and the run keep pi', async (t) => {
  const root = await repository(ORIGIN);
  const { fake, other } = await goingRun(t, root, ['--cli', 'pi']);
  other.send({ type: 'stop', root });
  await other.next((value) => value.type === 'runs' && value.runs[root]?.status === 'stopping');
  const started = startCommand(t, root, ['--cli', 'claude']);
  assert.equal(await started.exited, 1);
  assert.match(started.stderr(), /^the run is stopping$/m);
  assert.equal(fake.controls().claimCli?.(), 'pi');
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
  assert.equal(await started.exited, 1);
  assert.match(
    started.stderr(),
    /the worker of the going run is older than next-issue, so it cannot switch the CLI\. Stop the run, then start it again/,
  );
  assert.equal(fake.controls().claimCli?.(), 'pi');
  fake.finish();
});

test('a user who runs start --cli pi while a run started without --cli has not read its config yet sees that the run has not read its CLI and exit code 1, and the run go on unchanged', async (t) => {
  const root = await repository(ORIGIN);
  const { fake } = await goingRun(t, root);
  const refused = startCommand(t, root, ['--cli', 'pi', '--watch', 'off']);
  assert.equal(await refused.exited, 1);
  assert.match(refused.stderr(), /the run has not read its CLI yet, try again soon/);
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.controls().watching.on(), true);
  fake.finish();
});

test('a user who runs start --hunt-severity high gets the run started hunting at high, and status shows hunt severity: high', async (t) => {
  const root = await repository(ORIGIN);
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const started = startCommand(t, root, ['--hunt', 'on', '--hunt-severity', 'high']);
  assert.equal(await started.exited, 0, started.stderr());
  assert.equal(fake.calls[0]?.args.huntSeverity, 'high');
  assert.equal(fake.controls().huntSeverity?.(), 'high');
  const status = cliCommand(t, root, ['status']);
  assert.equal(await status.exited, 0, status.stderr());
  assert.match(status.stdout(), /^hunting: on\nhunt severity: high$/m);
  fake.finish();
});

test('a user who runs start with --hunt-severity and another value sees an error that names the flag, exit code 1 and no run started', async (t) => {
  const root = await repository(ORIGIN);
  const fake = fakeRuns();
  await fakeWorker(t, root, fake.runRepo);
  const started = startCommand(t, root, ['--hunt-severity', 'critical']);
  assert.equal(await started.exited, 1);
  assert.match(started.stderr(), /`--hunt-severity` takes `high`, `medium` or `low`/);
  assert.equal(fake.calls.length, 0);
});

test('a user who runs start --hunt-severity low while a run hunting at high is going sees the run switch to low, hunt severity: low in the status and exit code 0', async (t) => {
  const root = await repository(ORIGIN);
  const { fake } = await goingRun(t, root, ['--hunt', 'on', '--hunt-severity', 'high']);
  const started = startCommand(t, root, ['--hunt-severity', 'low']);
  assert.equal(await started.exited, 0, started.stderr());
  assert.match(started.stderr(), /^a run is going already$/m);
  assert.match(started.stderr(), /^hunting: on\nhunt severity: low$/m);
  assert.equal(fake.controls().huntSeverity?.(), 'low');
  assert.equal(fake.calls.length, 1);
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
    assert.equal(await switched.exited, 0, switched.stderr());
    assert.equal(switched.stdout(), 'watching on, hunting on, hunt severity low\n');
    assert.equal(fake.controls().hunting?.on(), true);
    assert.equal(fake.controls().huntSeverity?.(), 'low');
  }
  fake.finish();
});

test('a user who runs hunt on --severity with another value sees an error that names the flag, exit code 1 and the run unchanged', async (t) => {
  const root = await repository(ORIGIN);
  const { fake } = await goingRun(t, root, ['--hunt-severity', 'high']);
  const switched = cliCommand(t, root, ['hunt', 'on', '--severity', 'critical']);
  assert.equal(await switched.exited, 1);
  assert.match(switched.stderr(), /`--severity` takes `high`, `medium` or `low`/);
  assert.equal(fake.controls().hunting?.on(), false);
  assert.equal(fake.controls().huntSeverity?.(), 'high');
  fake.finish();
});

test('a user who runs hunt on --severity low while a worker older than next-issue has a run going sees that the worker cannot switch the hunt severity, exit code 1 and hunting still off', async (t) => {
  const root = await repository(ORIGIN);
  await olderToggleWorker(t, root, true);
  const switched = cliCommand(t, root, ['hunt', 'on', '--severity', 'low']);
  assert.equal(await switched.exited, 1);
  assert.match(
    switched.stderr(),
    /the worker of the going run is older than next-issue, so it cannot switch the hunt severity\. Stop the run, then start it again/,
  );
  const status = cliCommand(t, root, ['status']);
  assert.equal(await status.exited, 0, status.stderr());
  assert.match(status.stdout(), /^hunting: off$/m);
});
