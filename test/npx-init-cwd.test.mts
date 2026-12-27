import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, vi, type TestContext } from 'vitest';
import { must } from '../src/shared/exec.mts';
import type { Repo } from '../src/shared/git.mts';
import { huntWorktree } from '../src/worker/hunt.mts';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { fakeClaude, text, toolUse } from './fake-claude.mts';
import { harness } from './harness.mts';
import { landedNames, pushBase, useGit } from './real-git.mts';
import { tempDir } from './temp-dir.mts';

const PACKAGE = JSON.stringify({
  name: 'app',
  version: '1.0.0',
  license: 'MIT',
  scripts: { lint: 'cd "$INIT_CWD" && test ! -e implementer.txt' },
});

async function npxClones(): Promise<{ repo: Repo; other: string }> {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  return { repo, other };
}

async function startHarness(t: TestContext, repo: Repo, startedWithNpx: boolean): Promise<void> {
  const started = await must('npm', ['exec', '-c', 'printenv INIT_CWD'], { cwd: repo.root });
  vi.stubEnv('INIT_CWD', startedWithNpx ? started : undefined);
  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
}

function recordInitCwd(path: string): string {
  return `printf '%s\\n' "\${INIT_CWD-unset}" >> '${path}'`;
}

async function seen(path: string): Promise<string[]> {
  const lines = (await readFile(path, 'utf8')).trim().split('\n');
  return [...new Set(lines)];
}

async function lintedByYarn(t: TestContext, startedWithNpx: boolean) {
  const { repo, other } = await npxClones();
  await pushBase(other, { 'package.json': PACKAGE });
  await git(repo.root, 'pull', '-q', 'origin', 'main');
  await startHarness(t, repo, startedWithNpx);
  const target = await harness(t, {
    root: repo.root,
    config: {
      maxCiFixes: 0,
      commands: {
        setup: 'true',
        format: 'true',
        typecheck: 'true',
        lint: 'yarn run lint',
        testChanged: 'true',
      },
    },
  });
  useGit(target, async () => undefined);
  target.context.ports.runCheck = PORTS.runCheck;
  const report = await target.run();
  return { outcome: report.outcome, landed: await landedNames(other) };
}

for (const [how, startedWithNpx] of [
  ['with npx', true],
  ['without npx', false],
] as const) {
  test(`a user who starts the harness ${how} and lints with a Yarn script that uses INIT_CWD gets a change that fails lint handed over, not landed`, async (t) => {
    const { outcome, landed } = await lintedByYarn(t, startedWithNpx);

    expect(landed).not.toContain('implementer.txt');
    expect(outcome).toBe('needs-human');
  });
}

test('a user who starts the harness with npx has setup, format, the checks and the git hooks run without the INIT_CWD of npx', async (t) => {
  const { repo } = await npxClones();
  const seenBy = await tempDir();
  const record = (name: string) => recordInitCwd(join(seenBy, name));
  const hook = join(repo.root, '.git', 'hooks', 'pre-commit');
  await writeFile(hook, `#!/bin/sh\n${record('hook')}\n`);
  await chmod(hook, 0o755);
  await startHarness(t, repo, true);
  const target = await harness(t, {
    root: repo.root,
    config: {
      commands: {
        setup: record('setup'),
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

  const report = await target.run();

  expect(report.outcome, target.comments.at(-1)).toBe('done');
  const names = ['setup', 'format', 'typecheck', 'lint', 'test', 'hook'];
  const values = await Promise.all(
    names.map(async (name) => [name, await seen(join(seenBy, name))]),
  );
  expect(Object.fromEntries(values)).toStrictEqual(
    Object.fromEntries(names.map((name) => [name, ['unset']])),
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
  test(`a user who starts the harness with npx has ${agent} run commands without the INIT_CWD of npx`, async (t) => {
    const { repo } = await npxClones();
    const cwd = await worktreeOf(repo);
    const seenBy = join(await tempDir(), 'agent');
    const fake = await fakeClaude([
      toolUse('Bash', { command: recordInitCwd(seenBy) }),
      text('done'),
    ]);
    t.onTestFinished(fake.close);
    vi.stubEnv('HOME', await tempDir());
    await startHarness(t, repo, true);

    await PORTS.runAgent(fake.recorder, { ...fake.request, cwd });

    expect(await seen(seenBy)).toStrictEqual(['unset']);
  });
}
