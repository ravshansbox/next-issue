import { chmod, mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { expect, test, vi, type TestContext } from 'vitest';
import { must } from '../src/shared/exec.mts';
import type { Repo } from '../src/shared/git.mts';
import { restoreSquashWorktree } from '../src/shared/worktree.mts';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { fakeClaude, text, toolUse } from './fake-claude.mts';
import { type Harness, harness } from './harness.mts';
import { landedFiles, pushBase, useGit } from './real-git.mts';
import { tempDir } from './temp-dir.mts';

const INSTALL = [
  'mkdir -p node_modules/.bin',
  'cp formatter.sh node_modules/.bin/project-format',
  'chmod +x node_modules/.bin/project-format',
].join(' && ');

async function addTool(path: string, script: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `#!/bin/sh\n${script}\n`);
  await chmod(path, 0o755);
}

async function npxClones(): Promise<{ repo: Repo; other: string }> {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  return { repo, other };
}

async function startWithNpx(t: TestContext, repo: Repo, before: string[] = []): Promise<void> {
  const path = await must('npm', ['exec', '-c', 'printenv PATH'], { cwd: repo.root });
  vi.stubEnv('PATH', [...before, path].join(delimiter));
  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
}

async function realTools(
  t: TestContext,
  repo: Repo,
  commands: { setup: string; format?: string; typecheck?: string; lint?: string },
): Promise<Harness> {
  const target = await harness(t, {
    root: repo.root,
    config: {
      commands: {
        format: 'true',
        typecheck: 'true',
        lint: 'true',
        testChanged: 'true',
        ...commands,
        setup: `if [ -f .git ]; then ${commands.setup}; fi`,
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

async function seen(path: string): Promise<string[]> {
  const lines = (await readFile(path, 'utf8')).trim().split('\n');
  return [...new Set(lines)];
}

const INSTALL_VERSION = [
  'mkdir -p node_modules/.bin',
  'cp version.sh node_modules/.bin/project-version',
  'chmod +x node_modules/.bin/project-version',
].join(' && ');

async function versionClones(): Promise<{ repo: Repo; other: string }> {
  const { repo, other } = await npxClones();
  await addTool(join(repo.root, 'node_modules', '.bin', 'project-version'), 'echo version 1');
  await pushBase(other, {
    '.gitignore': 'node_modules/\n',
    'version.sh': '#!/bin/sh\necho version 2\n',
  });
  return { repo, other };
}

test('a user who starts the harness with npx gets the change formatted by the formatter version that the branch installs, not by the older one in the main worktree', async (t) => {
  const { repo, other } = await npxClones();
  await addTool(
    join(repo.root, 'node_modules', '.bin', 'project-format'),
    'echo version 1 > style.txt',
  );
  await pushBase(other, {
    '.gitignore': 'node_modules/\n',
    'formatter.sh': '#!/bin/sh\necho version 2 > style.txt\n',
    'style.txt': 'version 2\n',
  });
  await startWithNpx(t, repo);
  const target = await realTools(t, repo, { setup: INSTALL, format: 'project-format' });

  const report = await target.run();

  expect(report.outcome, target.comments.at(-1)).toBe('done');
  expect((await landedFiles(other))['style.txt']).toBe('version 2');
});

test('a user who starts the harness with npx has setup, format, the checks and the git hooks run the tool version of the issue worktree', async (t) => {
  const { repo } = await versionClones();
  const seenBy = await tempDir();
  const record = (name: string) => `project-version >> '${join(seenBy, name)}'`;
  await addTool(join(repo.root, '.git', 'hooks', 'pre-commit'), record('hook'));
  await startWithNpx(t, repo);
  const target = await realTools(t, repo, {
    setup: `${INSTALL_VERSION} && ${record('setup')}`,
    format: record('format'),
    typecheck: record('typecheck'),
    lint: record('lint'),
  });

  const report = await target.run();

  expect(report.outcome, target.comments.at(-1)).toBe('done');
  const names = ['setup', 'format', 'typecheck', 'lint', 'hook'];
  const versions = await Promise.all(
    names.map(async (name) => [name, await seen(join(seenBy, name))]),
  );
  expect(Object.fromEntries(versions)).toStrictEqual(
    Object.fromEntries(names.map((name) => [name, ['version 2']])),
  );
});

test('a user who starts the harness with npx has an agent run the tool version of the issue worktree', async (t) => {
  const { repo } = await versionClones();
  const seenBy = await tempDir();
  const fake = await fakeClaude([
    toolUse('Bash', { command: `project-version > '${join(seenBy, 'agent')}'` }),
    text('done'),
  ]);
  t.onTestFinished(fake.close);
  vi.stubEnv('HOME', await tempDir());
  await startWithNpx(t, repo);
  const target = await realTools(t, repo, { setup: INSTALL_VERSION });
  const { ports } = target.context;
  const scripted = ports.runAgent;
  ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      await PORTS.runAgent(recorder, {
        ...request,
        cli: 'claude',
        model: 'opus',
        runtime: fake.request.runtime,
      });
    }
    return scripted(recorder, request);
  };

  const report = await target.run();

  expect(report.outcome, target.comments.at(-1)).toBe('done');
  expect(await seen(join(seenBy, 'agent'))).toStrictEqual(['version 2']);
});

test('a user who starts the harness with npx keeps the PATH order, with only the node_modules folders of the main worktree swapped for those of the issue worktree', async (t) => {
  const { repo } = await versionClones();
  const main = await realpath(repo.root);
  const outside = await tempDir();
  const nested = join('packages', 'app', 'node_modules', '.bin');
  await addTool(join(outside, 'node_modules', '.bin', 'outside-tool'), 'echo outside');
  await addTool(join(main, 'node_modules', '.bin', 'outside-tool'), 'echo main');
  await addTool(join(main, 'bin', 'main-tool'), 'echo main bin');
  await addTool(join(main, nested, 'nested-tool'), 'echo version 1');
  const seenBy = await tempDir();
  const record = (name: string) => `${name} > '${join(seenBy, name)}'`;
  await startWithNpx(t, repo, [
    join(outside, 'node_modules', '.bin'),
    join(main, nested),
    join(main, 'bin'),
  ]);
  const target = await realTools(t, repo, {
    setup: [
      INSTALL_VERSION,
      `mkdir -p ${nested} bin`,
      `cp version.sh ${join(nested, 'nested-tool')}`,
      'cp version.sh bin/main-tool',
      'cp version.sh node_modules/.bin/outside-tool',
      `chmod +x ${join(nested, 'nested-tool')} bin/main-tool node_modules/.bin/outside-tool`,
      record('outside-tool'),
      record('main-tool'),
      record('nested-tool'),
    ].join(' && '),
  });

  await target.run();

  expect({
    outside: await seen(join(seenBy, 'outside-tool')),
    mainBin: await seen(join(seenBy, 'main-tool')),
    nested: await seen(join(seenBy, 'nested-tool')),
  }).toStrictEqual({ outside: ['outside'], mainBin: ['main bin'], nested: ['version 2'] });
});

test('a user who keeps .worktrees as a link to another folder and starts the harness with npx gets the tool version of the issue worktree', async (t) => {
  const { repo } = await versionClones();
  await symlink(await tempDir(), join(repo.root, '.worktrees'));
  const seenBy = await tempDir();
  await startWithNpx(t, repo);
  const target = await realTools(t, repo, {
    setup: INSTALL_VERSION,
    typecheck: `project-version > '${join(seenBy, 'typecheck')}'`,
  });

  const report = await target.run();

  expect(report.outcome, target.comments.at(-1)).toBe('done');
  expect(await seen(join(seenBy, 'typecheck'))).toStrictEqual(['version 2']);
});

test('a user who keeps .worktrees as a link to another folder and starts the harness with npx gets the tool version of the issue worktree when the worktree is reused', async (t) => {
  const { repo } = await versionClones();
  await symlink(await tempDir(), join(repo.root, '.worktrees'));
  await git(repo.root, 'worktree', 'add', '-b', '7', join('.worktrees', 'next-issue-7'));
  const seenBy = await tempDir();
  await startWithNpx(t, repo);
  const target = await realTools(t, repo, {
    setup: INSTALL_VERSION,
    typecheck: `project-version > '${join(seenBy, 'typecheck')}'`,
  });

  const report = await target.run();

  expect(report.outcome, target.comments.at(-1)).toBe('done');
  expect(await seen(join(seenBy, 'typecheck'))).toStrictEqual(['version 2']);
});

test('a user who keeps .worktrees as a link to another folder and resumes a squash after starting with npx has a git hook run the tool version of the issue worktree', async (t) => {
  const { repo } = await versionClones();
  await symlink(await tempDir(), join(repo.root, '.worktrees'));
  const worktree = join(repo.root, '.worktrees', 'next-issue-7');
  await git(repo.root, 'fetch', 'origin');
  await git(repo.root, 'worktree', 'add', '-b', '7', worktree, 'origin/main');
  await addTool(join(worktree, 'node_modules', '.bin', 'project-version'), 'echo version 2');
  const seenBy = await tempDir();
  await addTool(
    join(repo.root, '.git', 'hooks', 'reference-transaction'),
    `project-version > '${join(seenBy, 'hook')}'`,
  );
  await startWithNpx(t, repo);

  await restoreSquashWorktree(repo, 7, '7', await git(repo.root, 'rev-parse', '7'));

  expect(await seen(join(seenBy, 'hook'))).toStrictEqual(['version 2']);
});
