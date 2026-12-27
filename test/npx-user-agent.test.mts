import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, vi, type TestContext } from 'vitest';
import { must } from '../src/shared/exec.mts';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { fakeClaude, text, toolUse } from './fake-claude.mts';
import { harness } from './harness.mts';
import { landedNames, pushBase, useGit } from './real-git.mts';
import { tempDir } from './temp-dir.mts';

const BUN_ONLY = JSON.stringify({
  name: 'app',
  version: '1.0.0',
  scripts: { preinstall: 'case "$npm_config_user_agent" in bun/*) ;; *) exit 1 ;; esac' },
});

const REGISTRY = 'https://registry.example.test/';

async function npxClones() {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  return { repo, other };
}

async function startHarness(t: TestContext, root: string, startedWithNpx: boolean): Promise<void> {
  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  vi.stubEnv('npm_config_user_agent', undefined);
  if (startedWithNpx) {
    const userAgent = await must('npm', ['exec', '-c', 'printenv npm_config_user_agent'], {
      cwd: root,
    });
    expect(userAgent).toMatch(/^npm\//);
    vi.stubEnv('npm_config_user_agent', userAgent);
  }
}

for (const [how, startedWithNpx] of [
  ['with npx', true],
  ['without npx', false],
] as const) {
  test(`a user who starts the harness ${how} in a Bun-only repository gets the issue landed after bun install`, async (t) => {
    const { repo, other } = await npxClones();
    await pushBase(other, { 'package.json': BUN_ONLY });
    await startHarness(t, repo.root, startedWithNpx);
    const target = await harness(t, {
      root: repo.root,
      config: {
        commands: {
          setup: 'bun install',
          format: 'true',
          typecheck: 'true',
          lint: 'true',
          testChanged: 'true',
        },
      },
    });
    useGit(target, async () => undefined);
    target.context.ports.runSetup = PORTS.runSetup;

    const report = await target.run();

    expect({ outcome: report.outcome, reason: report.reason }).toStrictEqual({
      outcome: 'done',
      reason: undefined,
    });
    expect(await landedNames(other)).toContain('implementer.txt');
  });
}

test('a user who starts the harness with npx has worktree commands, hooks and agents keep the configured npm registry but not the npm user agent', async (t) => {
  const { repo } = await npxClones();
  const seenBy = await tempDir();
  const record = (name: string) =>
    `printf '%s %s\\n' "\${npm_config_user_agent-unset}" "\${npm_config_registry-unset}" >> '${join(seenBy, name)}'`;
  const hook = join(repo.root, '.git', 'hooks', 'pre-commit');
  await writeFile(hook, `#!/bin/sh\n${record('hook')}\n`);
  await chmod(hook, 0o755);
  const fake = await fakeClaude([toolUse('Bash', { command: record('agent') }), text('done')]);
  t.onTestFinished(fake.close);
  await startHarness(t, repo.root, true);
  vi.stubEnv('HOME', await tempDir());
  vi.stubEnv('npm_config_registry', REGISTRY);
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
  const { ports } = target.context;
  Object.assign(ports, {
    runSetup: PORTS.runSetup,
    runCheck: PORTS.runCheck,
    runFormat: PORTS.runFormat,
  });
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
  const names = ['setup', 'format', 'typecheck', 'lint', 'test', 'hook', 'agent'];
  const values = await Promise.all(
    names.map(async (name) => {
      const lines = (await readFile(join(seenBy, name), 'utf8')).trim().split('\n');
      return [name, [...new Set(lines)]];
    }),
  );
  expect(Object.fromEntries(values)).toStrictEqual(
    Object.fromEntries(names.map((name) => [name, [`unset ${REGISTRY}`]])),
  );
});
