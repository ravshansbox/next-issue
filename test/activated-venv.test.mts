import { chmod, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { delimiter, join, sep } from 'node:path';
import { expect, test, vi, type TestContext } from 'vitest';
import { must } from '../src/shared/exec.mts';
import type { Repo } from '../src/shared/git.mts';
import { hunter, huntWorktree } from '../src/worker/hunt.mts';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { fakeClaude, text, toolUse } from './fake-claude.mts';
import { harness, result } from './harness.mts';
import { pushBase, useGit } from './real-git.mts';
import { tempDir } from './temp-dir.mts';

const BACKEND = `import os, zipfile

def build_editable(directory, config_settings=None, metadata_directory=None):
    name = 'app-1.0-py3-none-any.whl'
    info = 'app-1.0.dist-info/'
    with zipfile.ZipFile(os.path.join(directory, name), 'w') as wheel:
        wheel.writestr('app.pth', os.getcwd())
        wheel.writestr(info + 'METADATA', 'Metadata-Version: 2.1\\nName: app\\nVersion: 1.0\\n')
        wheel.writestr(info + 'WHEEL', 'Wheel-Version: 1.0\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n')
        wheel.writestr(info + 'RECORD', '')
    return name
`;

const PROJECT = {
  '.gitignore': '.venv/\n__pycache__/\n',
  'app.py': 'VERSION = 1\n',
  'backend.py': BACKEND,
  'pyproject.toml':
    '[build-system]\nrequires = []\nbuild-backend = "backend"\nbackend-path = ["."]\n\n[project]\nname = "app"\nversion = "1.0"\n',
};

const ENVIRONMENT = join('tools', 'environment');

async function venvClones(): Promise<{ repo: Repo; other: string }> {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  return { repo, other };
}

async function activate(t: TestContext, environment: string, spelling = '') {
  const outside = await tempDir();
  const before = join(outside, 'before');
  const after = join(outside, 'after');
  const bin = join(environment, 'bin');
  await mkdir(bin, { recursive: true });
  vi.stubEnv('VIRTUAL_ENV', environment);
  vi.stubEnv('PATH', [before, `${bin}${spelling}`, after, process.env.PATH].join(delimiter));
  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  return { before, after };
}

function recordEnvironment(path: string): string {
  return `printf '%s\\n%s\\n' "\${VIRTUAL_ENV-unset}" "$PATH" >> '${path}'`;
}

async function seen(path: string, before: string) {
  const lines = (await readFile(path, 'utf8')).trim().split('\n');
  const runs = lines.flatMap((virtualEnv, index) => {
    if (index % 2 === 1) {
      return [];
    }
    const entries = (lines[index + 1] ?? '').split(delimiter);
    const start = entries.indexOf(before);
    return [JSON.stringify({ virtualEnv, path: entries.slice(start, start + 3) })];
  });
  return [...new Set(runs)].map((run) => JSON.parse(run) as unknown);
}

async function recordedByCommands(t: TestContext, repo: Repo, seenBy: string) {
  const record = (name: string) => recordEnvironment(join(seenBy, name));
  const hook = join(repo.root, '.git', 'hooks', 'pre-commit');
  await writeFile(hook, `#!/bin/sh\n${record('hook')}\n`);
  await chmod(hook, 0o755);
  const target = await harness(t, {
    root: repo.root,
    config: {
      commands: {
        setup: `if [ -f .git ]; then ${record('setup')}; fi`,
        format: record('format'),
        typecheck: record('typecheck'),
        lint: record('lint'),
        testChanged: record('test'),
      },
    },
  });
  useGit(target, async () => undefined);
  Object.assign(target.context.ports, {
    runSetup: PORTS.runSetup,
    runCheck: PORTS.runCheck,
    runFormat: PORTS.runFormat,
  });
  return target;
}

const NAMES = ['setup', 'format', 'typecheck', 'lint', 'test', 'hook'];

async function seenByCommands(seenBy: string, before: string) {
  const values = await Promise.all(
    NAMES.map(async (name) => [name, await seen(join(seenBy, name), before)]),
  );
  return Object.fromEntries(values);
}

test('a user who starts the harness from an activated Python virtual environment keeps that environment on the main worktree after an issue lands', async (t) => {
  const { repo, other } = await venvClones();
  const main = await realpath(repo.root);
  await pushBase(other, PROJECT);
  await git(main, 'pull', '-q', 'origin', 'main');
  await must('python3', ['-m', 'venv', '.venv'], { cwd: main });
  const environment = join(main, '.venv');
  const python = join(environment, 'bin', 'python');
  await must(python, ['-m', 'pip', 'install', '-q', '-e', '.'], { cwd: main });
  const elsewhere = await tempDir();
  const imported = () =>
    must(python, ['-c', 'import app; print(app.__file__)'], { cwd: elsewhere }).catch(
      (error: Error) => error.message,
    );
  expect(await imported()).toBe(join(main, 'app.py'));
  await activate(t, environment);
  const target = await harness(t, {
    root: repo.root,
    config: {
      commands: {
        setup: 'python3 -m venv .venv && pip install -q -e .',
        format: 'true',
        typecheck: 'true',
        lint: 'true',
        testChanged: 'true',
      },
    },
  });
  useGit(target, async () => undefined);
  Object.assign(target.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });

  const report = await target.run();

  expect(report.outcome, target.comments.at(-1)).toBe('done');
  expect(await imported()).toBe(join(main, 'app.py'));
}, 120_000);

test('a user who lists two hunters and a judge and starts the harness from an activated Python virtual environment keeps that environment on the main worktree after a hunt', async (t) => {
  const { repo, other } = await venvClones();
  const main = await realpath(repo.root);
  await pushBase(other, PROJECT);
  await git(main, 'pull', '-q', 'origin', 'main');
  await must('python3', ['-m', 'venv', '.venv'], { cwd: main });
  const environment = join(main, '.venv');
  const python = join(environment, 'bin', 'python');
  await must(python, ['-m', 'pip', 'install', '-q', '-e', '.'], { cwd: main });
  const elsewhere = await tempDir();
  const imported = () =>
    must(python, ['-c', 'import app; print(app.__file__)'], { cwd: elsewhere });
  expect(await imported()).toBe(join(main, 'app.py'));
  await activate(t, environment);
  const target = await harness(t, {
    root: main,
    config: {
      models: { hunter: ['sonnet', 'haiku', 'opus'] },
      commands: {
        setup: 'python3 -m venv .venv && pip install -q -e .',
        format: 'true',
        typecheck: 'true',
        lint: 'true',
        testChanged: 'true',
      },
    },
  });
  const { discardChanges, revision, runSetup } = PORTS;
  Object.assign(target.context.ports, { huntWorktree, discardChanges, revision, runSetup });
  target.context.ports.runAgent = async () => result('candidate: none');

  await hunter(target.context).hunt(1);

  expect(await imported()).toBe(join(main, 'app.py'));
}, 120_000);

test('a user who starts the harness with an activated environment of the main worktree has setup, format, the checks and the git hooks use the same environment folder of the issue worktree at the same PATH position', async (t) => {
  const { repo } = await venvClones();
  const { before, after } = await activate(t, join(repo.root, ENVIRONMENT));
  const seenBy = await tempDir();
  const target = await recordedByCommands(t, repo, seenBy);

  const report = await target.run();

  expect(report.outcome, target.comments.at(-1)).toBe('done');
  const bin = join(repo.root, '.worktrees', 'next-issue-7', ENVIRONMENT, 'bin');
  const expected = [{ virtualEnv: 'unset', path: [before, bin, after] }];
  expect(await seenByCommands(seenBy, before)).toStrictEqual(
    Object.fromEntries(NAMES.map((name) => [name, expected])),
  );
});

test('a user whose PATH names the activated environment folder with a trailing slash has setup, format, the checks and the git hooks use the environment of the issue worktree', async (t) => {
  const { repo } = await venvClones();
  const { before, after } = await activate(t, join(repo.root, ENVIRONMENT), sep);
  const seenBy = await tempDir();
  const target = await recordedByCommands(t, repo, seenBy);

  const report = await target.run();

  expect(report.outcome, target.comments.at(-1)).toBe('done');
  const bin = join(repo.root, '.worktrees', 'next-issue-7', ENVIRONMENT, 'bin');
  const expected = [{ virtualEnv: 'unset', path: [before, bin, after] }];
  expect(await seenByCommands(seenBy, before)).toStrictEqual(
    Object.fromEntries(NAMES.map((name) => [name, expected])),
  );
});

test('a user who starts the harness with an activated environment outside the main worktree has setup, format, the checks and the git hooks keep VIRTUAL_ENV and PATH', async (t) => {
  const { repo } = await venvClones();
  const environment = join(await tempDir(), '.venv');
  const { before, after } = await activate(t, environment);
  const seenBy = await tempDir();
  const target = await recordedByCommands(t, repo, seenBy);

  const report = await target.run();

  expect(report.outcome, target.comments.at(-1)).toBe('done');
  const expected = [{ virtualEnv: environment, path: [before, join(environment, 'bin'), after] }];
  expect(await seenByCommands(seenBy, before)).toStrictEqual(
    Object.fromEntries(NAMES.map((name) => [name, expected])),
  );
});

for (const [agent, worktreeOf] of [
  [
    'an agent in the issue worktree',
    async (repo: Repo) => {
      const path = join(repo.root, '.worktrees', 'next-issue-7');
      await git(repo.root, 'worktree', 'add', '-q', '-b', '7', path, 'origin/main');
      return path;
    },
  ],
  [
    'the hunter in the hunt worktree',
    async (repo: Repo) => (await huntWorktree(repo, 'main', 'origin')).path,
  ],
  [
    'the second hunter in its hunt worktree',
    async (repo: Repo) => (await huntWorktree(repo, 'main', 'origin', 2)).path,
  ],
] as const) {
  test(`a user who starts the harness with an activated environment of the main worktree has ${agent} use the same environment folder of that worktree at the same PATH position`, async (t) => {
    const { repo } = await venvClones();
    const cwd = await worktreeOf(repo);
    const seenBy = join(await tempDir(), 'agent');
    const fake = await fakeClaude([
      toolUse('Bash', { command: recordEnvironment(seenBy) }),
      text('done'),
    ]);
    t.onTestFinished(fake.close);
    vi.stubEnv('HOME', await tempDir());
    const { before, after } = await activate(t, join(repo.root, ENVIRONMENT));

    await PORTS.runAgent(fake.recorder, { ...fake.request, cwd });

    const recorded = (await seen(seenBy, before)) as { virtualEnv: string; path: string[] }[];
    expect(recorded).toStrictEqual([
      { virtualEnv: 'unset', path: [before, join(cwd, ENVIRONMENT, 'bin'), after] },
    ]);
  });
}
