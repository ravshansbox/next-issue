import { existsSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type TestContext } from 'vitest';
import type { Config } from '../src/shared/config.mts';
import type { Repo } from '../src/shared/git.mts';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { type Harness, harness, type Plan } from './harness.mts';
import { pushBase, remoteMain, useGit } from './real-git.mts';
import { tempDir } from './temp-dir.mts';

type Fixture = { repo: Repo; other: string; log: string };

async function fixture(): Promise<Fixture> {
  const cloned = await clones();
  const repo = { ...cloned.repo, root: await realpath(cloned.repo.root) };
  const { other } = cloned;
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  return { repo, other, log: join(await tempDir(), 'setup.log') };
}

function inMain(root: string, script: string): string {
  return `if [ "$(pwd -P)" = '${root}' ]; then ${script}; fi`;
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
      commands: { setup, format: 'true', typecheck: 'true', lint: 'true', testChanged: 'true' },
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

test('a user whose base got new commits gets the local base fast-forwarded and no setup run in the main worktree when the harness opens an issue', async (t) => {
  const at = await fixture();
  await pushBase(at.other, { 'deps.txt': 'left-pad\n' });
  const pushed = await remoteMain(at.other);
  const target = await mainHarness(t, at, inMain(at.repo.root, record(at.log)), {
    stopNowDuring: 'implementer',
  });

  expect((await target.run()).outcome).toBe('stopped');

  expect(await git(at.repo.root, 'rev-parse', 'HEAD')).toBe(pushed);
  expect(await lines(at.log)).toStrictEqual([]);
});

test('a user whose change the harness lands gets the local base fast-forwarded and no setup run in the main worktree', async (t) => {
  const at = await fixture();
  const target = await mainHarness(t, at, inMain(at.repo.root, record(at.log)));

  expect((await target.run()).outcome).toBe('done');

  expect(await git(at.repo.root, 'rev-parse', 'HEAD')).toBe(await remoteMain(at.other));
  expect(await lines(at.log)).toStrictEqual([]);
});

test('a user whose landed change the harness reverts gets the local base fast-forwarded to the revert and no setup run in the main worktree', async (t) => {
  const at = await fixture();
  const target = await mainHarness(
    t,
    at,
    inMain(at.repo.root, record(at.log)),
    { baseChecks: ['fail'] },
    { maxCiFixes: 0 },
  );

  expect((await target.run()).outcome).toBe('needs-human');

  expect(await git(at.repo.root, 'rev-parse', 'HEAD')).toBe(await remoteMain(at.other));
  expect(await lines(at.log)).toStrictEqual([]);
});
