import { existsSync } from 'node:fs';
import { appendFile, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type TestContext } from 'vitest';
import { discardChanges, ignoredPaths, revision } from '../src/shared/git.mts';
import { huntPath } from '../src/shared/worktree.mts';
import { hunter, huntWorktree } from '../src/worker/hunt.mts';
import { PORTS } from '../src/worker/ports.mts';
import { clones, commit, git } from './clones.mts';
import { type Harness, harness, HARNESS_COMMANDS, ISSUE, type Plan, runLoop } from './harness.mts';
import { tempDir } from './temp-dir.mts';

const FILED = 'Filed.\nissue: https://github.com/acme/tool/issues/9';

async function setupHunt(t: TestContext, script: string, plan: Plan = {}) {
  const { repo, other } = await clones();
  const log = join(await tempDir(), 'setup.log');
  await appendFile(join(repo.root, '.git', 'info', 'exclude'), '\nnode_modules/\n');
  const target = await harness(t, {
    root: repo.root,
    hunterText: FILED,
    ...plan,
    config: {
      commands: { ...HARNESS_COMMANDS, setup: `git rev-parse HEAD >> '${log}'\n${script}` },
      ...plan.config,
    },
  });
  const fakePorts = { ...target.context.ports };
  Object.assign(target.context.ports, {
    huntWorktree,
    runSetup: PORTS.runSetup,
    discardChanges,
    ignoredPaths,
    revision,
  });
  const setups = async (): Promise<string[]> =>
    existsSync(log) ? (await readFile(log, 'utf8')).trim().split('\n') : [];
  return { repo, other, target, setups, path: huntPath(repo), fakePorts };
}

async function moveBase(other: string): Promise<string> {
  const moved = await commit(other, 'b.txt');
  await git(other, 'push', '-q', 'origin', 'main');
  return moved;
}

function setupsSeenByHunter(target: Harness, setups: () => Promise<string[]>): number[] {
  const seen: number[] = [];
  const runAgent = target.context.ports.runAgent;
  target.context.ports.runAgent = async (...args) => {
    seen.push((await setups()).length);
    return runAgent(...args);
  };
  return seen;
}

function failures(target: Harness): unknown[] {
  return target.events.filter((record) => /^(setup|hunt)\.(fail|error)$/.test(String(record.kind)));
}

test('a user who hunts for the first time gets the setup command run in the new hunt worktree before the hunter starts', async (t) => {
  const { repo, target, setups, path } = await setupHunt(t, 'pwd -P > node_modules.cwd');
  const seen = setupsSeenByHunter(target, setups);

  await hunter(target.context).hunt(1);

  expect(await setups()).toStrictEqual([await git(repo.root, 'rev-parse', 'origin/main')]);
  expect(seen).toStrictEqual([1]);
  expect(existsSync(path)).toBe(true);
});

test('a user whose base gets a new commit gets the setup command run again on that commit before the next hunter starts', async (t) => {
  const { repo, other, target, setups } = await setupHunt(t, 'true');
  const seen = setupsSeenByHunter(target, setups);
  const first = await git(repo.root, 'rev-parse', 'origin/main');
  const watched = hunter(target.context);

  await watched.hunt(1);
  const moved = await moveBase(other);
  await watched.hunt(1);

  expect(await setups()).toStrictEqual([first, moved]);
  expect(seen).toStrictEqual([1, 2]);
});

test('a user who hunts twice on an unchanged base gets the second hunter started without the setup command running again', async (t) => {
  const { target, setups } = await setupHunt(t, 'true');
  const seen = setupsSeenByHunter(target, setups);
  const watched = hunter(target.context);

  await watched.hunt(1);
  await watched.hunt(1);

  expect(seen).toStrictEqual([1, 1]);
});

test('a user whose hunt worktree is removed between hunts gets the setup command run in the new one', async (t) => {
  const { target, setups, path } = await setupHunt(t, 'true');
  const watched = hunter(target.context);

  await watched.hunt(1);
  await rm(path, { recursive: true });
  await watched.hunt(1);

  expect((await setups()).length).toBe(2);
});

test('a user whose hunt worktree is removed before a hunt skipped on an unchanged base gets no second setup run', async (t) => {
  const { target, setups, path } = await setupHunt(t, 'true', {
    hunterText: 'Nothing found.\nissue: none',
  });
  const watched = hunter(target.context);

  await watched.hunt(1);
  await rm(path, { recursive: true });
  await watched.hunt(1);

  expect(target.events.some((record) => record.kind === 'hunt.skip')).toBe(true);
  expect((await setups()).length).toBe(1);
});

test('a user whose setup command fails sees no hunter, the failure in the run log, and setup run again at the next hunt', async (t) => {
  const { target, setups } = await setupHunt(t, 'exit 1');
  const watched = hunter(target.context);

  expect(await watched.hunt(1)).toBe(false);
  expect(await watched.hunt(1)).toBe(false);

  expect((await setups()).length).toBe(2);
  expect(target.prompts).toStrictEqual([]);
  expect(failures(target)).not.toStrictEqual([]);
  expect(target.context.setupBroken).not.toBe(true);
});

test('a user whose setup command exceeds setupTimeoutMinutes sees no hunter, the failure in the run log, and setup run again at the next hunt', async (t) => {
  const { target, setups } = await setupHunt(t, 'sleep 30', {
    config: { setupTimeoutMinutes: 0.02 },
  });
  const watched = hunter(target.context);

  expect(await watched.hunt(1)).toBe(false);
  expect(await watched.hunt(1)).toBe(false);

  expect((await setups()).length).toBe(2);
  expect(target.prompts).toStrictEqual([]);
  expect(failures(target)).not.toStrictEqual([]);
});

test('a user whose setup fails in the hunt worktree and then for one issue gets the next issue claimed', async (t) => {
  const { target, fakePorts } = await setupHunt(t, 'exit 1', {
    open: [ISSUE, { ...ISSUE, number: 8 }],
  });
  await hunter(target.context).hunt(1);
  const codes = [1];
  Object.assign(target.context.ports, fakePorts, {
    runSetup: async () => ({ code: codes.shift() ?? 0, stderr: '' }),
  });

  const reports = await runLoop(target, 1);

  expect(reports.map((report) => report.issue)).toStrictEqual([7, 8]);
});

test('a user whose setup command changes files gets a hunter that sees the committed files and the ignored ones', async (t) => {
  const { target, path } = await setupHunt(
    t,
    'echo changed > a.txt\necho stray > stray.txt\nmkdir -p node_modules\necho kept > node_modules/kept',
  );
  let seen: { tracked: string; status: string; stray: boolean; ignored: boolean } | undefined;
  const runAgent = target.context.ports.runAgent;
  target.context.ports.runAgent = async (...args) => {
    seen = {
      tracked: await readFile(join(path, 'a.txt'), 'utf8'),
      status: await git(path, 'status', '--porcelain'),
      stray: existsSync(join(path, 'stray.txt')),
      ignored: existsSync(join(path, 'node_modules', 'kept')),
    };
    return runAgent(...args);
  };

  await hunter(target.context).hunt(1);

  expect(seen).toStrictEqual({ tracked: 'a.txt\n', status: '', stray: false, ignored: true });
});
