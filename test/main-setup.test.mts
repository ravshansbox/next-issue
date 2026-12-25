import { existsSync } from 'node:fs';
import { readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type TestContext, vi } from 'vitest';
import type { Config } from '../src/shared/config.mts';
import type { Repo } from '../src/shared/git.mts';
import { oneAtATime } from '../src/shared/lock.mts';
import { processIssue } from '../src/worker/pipeline.mts';
import { PORTS } from '../src/worker/ports.mts';
import { clones, commit, git } from './clones.mts';
import { type Harness, harness, ISSUE, type Plan } from './harness.mts';
import { pushBase, remoteMain, useGit } from './real-git.mts';
import { tempDir } from './temp-dir.mts';

vi.mock('../src/shared/lock.mts', { spy: true });

type Fixture = { repo: Repo; other: string; log: string };

async function fixture(): Promise<Fixture> {
  const cloned = await clones();
  const repo = { ...cloned.repo, root: await realpath(cloned.repo.root) };
  const { other } = cloned;
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  return { repo, other, log: join(await tempDir(), 'setup.log') };
}

function inMain(root: string, script: string, elsewhere = 'true'): string {
  return `if [ "$(pwd -P)" = '${root}' ]; then ${script}; else ${elsewhere}; fi`;
}

function record(log: string): string {
  return `git rev-parse HEAD >> '${log}'`;
}

async function lines(log: string): Promise<string[]> {
  return existsSync(log) ? (await readFile(log, 'utf8')).trim().split('\n') : [];
}

async function mainHarness(
  t: TestContext,
  { repo }: Fixture,
  setup: string,
  plan: Plan = {},
  config: Partial<Config> = {},
): Promise<Harness> {
  const target = await harness(t, {
    ...plan,
    root: repo.root,
    config: {
      commands: { setup, format: 'true', typecheck: 'true', lint: 'true', test: 'true' },
      ...config,
    },
  });
  useGit(target, async () => undefined);
  Object.assign(target.context.ports, {
    runSetup: PORTS.runSetup,
    fastForwardBase: PORTS.fastForwardBase,
    pushBranch: PORTS.pushBranch,
    deleteBranch: PORTS.deleteBranch,
    deleteRemoteBranch: PORTS.deleteRemoteBranch,
    isOnBase: PORTS.isOnBase,
    baseMoved: PORTS.baseMoved,
    reapplyRevert: PORTS.reapplyRevert,
  });
  return target;
}

test('a user whose base got new commits sees setup run in the main worktree when the harness opens an issue', async (t) => {
  const at = await fixture();
  await pushBase(at.other, { 'deps.txt': 'left-pad\n' });
  const pushed = await remoteMain(at.other);
  const target = await mainHarness(t, at, inMain(at.repo.root, record(at.log)), {
    stopNowDuring: 'implementer',
  });

  expect((await target.run()).outcome).toBe('stopped');

  expect(await lines(at.log)).toStrictEqual([pushed]);
});

test('a user whose change the harness lands sees setup run once in the main worktree, on the landed commit', async (t) => {
  const at = await fixture();
  const target = await mainHarness(t, at, inMain(at.repo.root, record(at.log)));

  expect((await target.run()).outcome).toBe('done');

  expect(await lines(at.log)).toStrictEqual([await remoteMain(at.other)]);
});

test('a user whose landed change the harness reverts sees setup run in the main worktree after the landing and after the revert', async (t) => {
  const at = await fixture();
  const target = await mainHarness(
    t,
    at,
    inMain(at.repo.root, record(at.log)),
    { baseChecks: ['fail'] },
    { maxCiFixes: 0 },
  );

  expect((await target.run()).outcome).toBe('needs-human');

  const reverted = await remoteMain(at.other);
  const landed = await git(at.other, 'rev-parse', `${reverted}^`);
  expect(await lines(at.log)).toStrictEqual([landed, reverted]);
});

test('a user with another branch checked out in the main worktree gets no setup run there', async (t) => {
  const at = await fixture();
  await git(at.repo.root, 'checkout', '-q', '-b', 'mine');
  await pushBase(at.other, { 'deps.txt': 'left-pad\n' });
  const target = await mainHarness(t, at, inMain(at.repo.root, record(at.log)));

  expect((await target.run()).outcome).toBe('done');

  expect(await lines(at.log)).toStrictEqual([]);
});

test('a user whose local base holds its own commit gets no setup run in the main worktree when the fast-forward is refused', async (t) => {
  const at = await fixture();
  await commit(at.repo.root, 'local.txt');
  await pushBase(at.other, { 'deps.txt': 'left-pad\n' });
  const target = await mainHarness(t, at, inMain(at.repo.root, record(at.log)));

  expect((await target.run()).outcome).toBe('done');

  expect(await lines(at.log)).toStrictEqual([]);
});

test('a user keeps their uncommitted edits and the changes of setup in the main worktree, with nothing staged or committed', async (t) => {
  const at = await fixture();
  const { root } = at.repo;
  await writeFile(join(root, 'a.txt'), 'person\n');
  await writeFile(join(root, 'note.txt'), 'note\n');
  await pushBase(at.other, { 'deps.txt': 'left-pad\n' });
  const setup = inMain(root, 'echo setup >> a.txt; echo made > generated.txt');
  const target = await mainHarness(t, at, setup);

  expect((await target.run()).outcome).toBe('done');

  expect(await readFile(join(root, 'a.txt'), 'utf8')).toBe('person\nsetup\nsetup\n');
  expect(await readFile(join(root, 'note.txt'), 'utf8')).toBe('note\n');
  expect(await readFile(join(root, 'generated.txt'), 'utf8')).toBe('made\n');
  expect(await git(root, 'diff', '--cached', '--name-only')).toBe('');
  expect(await git(root, 'stash', 'list')).toBe('');
  expect(await git(root, 'rev-parse', 'HEAD')).toBe(await remoteMain(at.other));
});

for (const [ending, script, config] of [
  ['fails', 'exit 3', {}],
  ['exceeds setupTimeoutMinutes', 'exec sleep 30', { setupTimeoutMinutes: 0.05 }],
] as const) {
  test(`a user whose setup ${ending} in the main worktree gets the issue done and the failure logged`, async (t) => {
    const at = await fixture();
    await pushBase(at.other, { 'deps.txt': 'left-pad\n' });
    const setup = inMain(at.repo.root, `${record(at.log)}; ${script}`);
    const target = await mainHarness(t, at, setup, {}, config);

    const report = await target.run();

    expect(report.outcome, target.comments.at(-1)).toBe('done');
    expect(report.halt).toBeFalsy();
    expect(await lines(at.log)).toHaveLength(2);
    const logged = Object.keys(target.context.recorder.summary().counts);
    expect(logged.filter((name) => /setup.*fail/.test(name))).not.toStrictEqual([]);
  });
}

test('a user whose setup fails in the main worktree and then in the next issue worktree keeps the run claiming issues', async (t) => {
  const at = await fixture();
  const next = { ...ISSUE, number: 8 };
  const setup = inMain(
    at.repo.root,
    `${record(at.log)}; exit 3`,
    `case "$(pwd -P)" in *next-issue-8) exit 4;; esac`,
  );
  const target = await mainHarness(t, at, setup, { open: [next] });

  expect((await target.run()).outcome).toBe('done');
  const report = await processIssue(target.context, next);

  expect(await lines(at.log)).toHaveLength(1);
  expect(report.reason).toBe('setup failed');
  expect(report.halt).toBeFalsy();
  expect(target.context.setupBroken).toBeFalsy();
});

test('a user running two issues at once never gets setup running twice at the same time in the main worktree', async (t) => {
  const at = await fixture();
  const next = { ...ISSUE, number: 8 };
  const setup = inMain(at.repo.root, record(at.log));
  await pushBase(at.other, { 'deps.txt': 'left-pad\n' });
  const target = await mainHarness(t, at, setup, { open: [next] });
  const turns = () =>
    vi.mocked(oneAtATime).mock.calls.filter(([root]) => root === at.repo.root).length;
  const running: number[] = [];
  let active = 0;
  let second: ReturnType<typeof processIssue> | undefined;
  target.context.ports.runSetup = async (command, cwd, timeoutMs) => {
    if (cwd !== at.repo.root) {
      return PORTS.runSetup(command, cwd, timeoutMs);
    }
    running.push(++active);
    if (second === undefined) {
      const before = turns();
      second = pushBase(at.other, { 'more.txt': 'more\n' }).then(() =>
        processIssue(target.context, next),
      );
      await vi.waitUntil(() => active > 1 || turns() > before, { timeout: 30_000 });
    }
    const result = await PORTS.runSetup(command, cwd, timeoutMs);
    active -= 1;
    return result;
  };

  await target.run();
  await second;

  expect(running.length).toBeGreaterThan(1);
  expect(Math.max(...running)).toBe(1);
});

test('a user who starts the harness with npx has setup in the main worktree run without the INIT_CWD and npm_config_user_agent of npx', async (t) => {
  const at = await fixture();
  vi.stubEnv('INIT_CWD', at.repo.root);
  vi.stubEnv('npm_config_user_agent', 'npm/11.0.0');
  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const setup = inMain(
    at.repo.root,
    `echo "\${INIT_CWD-unset} \${npm_config_user_agent-unset}" >> '${at.log}'`,
  );
  const target = await mainHarness(t, at, setup);

  expect((await target.run()).outcome).toBe('done');

  expect(await lines(at.log)).toStrictEqual(['unset unset']);
});
