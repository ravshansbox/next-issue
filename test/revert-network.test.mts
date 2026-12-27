import { readFile, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, expect, type TestContext, test } from 'vitest';
import { must } from '../src/shared/exec.mts';
import { setRetrySleep } from '../src/shared/gh.mts';
import { isOnBase } from '../src/shared/git.mts';
import { clones, commit, git } from './clones.mts';
import { fakeClock } from './fake-clock.mts';
import { type Harness, harness } from './harness.mts';
import { landedNames, useGit } from './real-git.mts';
import { tempDir } from './temp-dir.mts';

beforeEach(() => setRetrySleep(fakeClock().sleep));
afterEach(() => setRetrySleep());

const LOST =
  "fatal: unable to access 'https://github.com/acme/tool.git/': Could not resolve host: github.com";
const DENIED =
  "remote: Permission to acme/tool.git denied to bot.\nfatal: unable to access 'https://github.com/acme/tool.git/': The requested URL returned error: 403";

type Fault = {
  firstPush?: 'lost before the remote' | 'lost after the remote' | 'denied';
  offline: number;
  pushError?: string;
};

async function faultyRemote(t: TestContext, { firstPush, offline, pushError = LOST }: Fault) {
  const real = await must('sh', ['-c', 'command -v git']);
  const dir = await tempDir();
  const started = join(dir, 'started');
  const pushes = join(dir, 'pushes');
  const failed = join(dir, 'failed');
  await writeFile(pushes, '');
  await writeFile(failed, '');
  await writeFile(join(dir, 'lost'), `${LOST}\n`);
  await writeFile(join(dir, 'denied'), `${DENIED}\n`);
  await writeFile(join(dir, 'cut'), `${pushError}\n`);
  const fault = {
    'lost before the remote': `cat "${dir}/cut" >&2; exit 128`,
    'lost after the remote': `"${real}" "$@"; cat "${dir}/lost" >&2; exit 128`,
    denied: `cat "${dir}/denied" >&2; exit 128`,
    none: ':',
  }[firstPush ?? 'none'];
  const unreachable = `if [ "$(wc -l <"${failed}")" -lt ${offline} ]; then
        echo fail >>"${failed}"
        cat "${dir}/lost" >&2
        exit 128
      fi`;
  const repeated = firstPush === 'denied' ? '-ge 1' : '-eq 1';
  const onPush = firstPush === undefined ? unreachable : ':';
  const afterFirstPush = firstPush === undefined ? 'true' : `[ -s "${pushes}" ]`;
  await writeFile(
    join(dir, 'git'),
    `#!/bin/sh
if [ -e "${started}" ]; then
  case " $* " in
    *" push --no-follow-tags "*)
      echo push >>"${pushes}"
      if [ "$(wc -l <"${pushes}")" ${repeated} ]; then
        ${fault}
      fi
      ${onPush} ;;
    *" fetch "*|*" ls-remote "*)
      if ${afterFirstPush}; then
        ${unreachable}
      fi ;;
  esac
fi
exec "${real}" "$@"
`,
    { mode: 0o755 },
  );
  const path = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${path}`;
  t.onTestFinished(() => {
    process.env.PATH = path;
  });
  return {
    start: () => writeFile(started, ''),
    pushes: async () => (await readFile(pushes, 'utf8')).split('\n').filter(Boolean).length,
  };
}

async function failedChange(t: TestContext, fault: Fault, beforePush?: (other: string) => unknown) {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const target = await harness(t, {
    root: repo.root,
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
  });
  useGit(target, async () => undefined);
  const remote = await faultyRemote(t, fault);
  const { ports } = target.context;
  ports.isOnBase = (_worktree, base, name, sha) => isOnBase(repo.root, base, name, sha);
  const revertOnBase = ports.revertOnBase;
  ports.revertOnBase = async (worktree, revert) => {
    await remote.start();
    return revertOnBase(worktree, {
      ...revert,
      pushing: async (sha) => {
        await revert.pushing(sha);
        await beforePush?.(other);
      },
    });
  };
  return { root: repo.root, target, other, remote };
}

async function reverts(other: string): Promise<number> {
  await git(other, 'fetch', '-q', 'origin');
  const subjects = await git(other, 'log', '--format=%s', 'origin/main');
  return subjects.split('\n').filter((subject) => subject.startsWith('revert:')).length;
}

async function expectReverted(target: Harness, other: string): Promise<void> {
  expect(await reverts(other)).toBe(1);
  expect(await landedNames(other)).not.toContain('implementer.txt');
  expect(target.comments.at(-1) ?? '').toMatch(/The harness reverted the change on main\./);
  const state = await target.state();
  expect(state?.reverting).toBe(undefined);
  expect(state?.halted).toBe(undefined);
}

test(
  'a user whose network drops while the worker reverts a failed change gets the change reverted once the connection returns, without a restart',
  { timeout: 60_000 },
  async (t) => {
    const { target, other } = await failedChange(t, { offline: 8 });

    const report = await target.run();

    expect(report.halt).toBe(undefined);
    await expectReverted(target, other);
  },
);

test(
  'a user whose revert reaches main while its push response and first check are lost gets the revert recorded without a second push',
  { timeout: 60_000 },
  async (t) => {
    const { target, other, remote } = await failedChange(t, {
      firstPush: 'lost after the remote',
      offline: 5,
    });

    const report = await target.run();

    expect(report.halt).toBe(undefined);
    expect(await remote.pushes()).toBe(1);
    await expectReverted(target, other);
  },
);

test(
  'a user whose revert push and first check are lost gets the revert pushed again once the worker sees it is not on main',
  { timeout: 60_000 },
  async (t) => {
    const { target, other, remote } = await failedChange(t, {
      firstPush: 'lost before the remote',
      offline: 5,
    });

    const report = await target.run();

    expect(report.halt).toBe(undefined);
    expect(await remote.pushes()).toBe(2);
    await expectReverted(target, other);
  },
);

test(
  'a user whose network stays down after a revert push keeps the revert saved as uncertain and sees no duplicate push',
  { timeout: 60_000 },
  async (t) => {
    const { target, remote } = await failedChange(t, {
      firstPush: 'lost after the remote',
      offline: 100_000,
    });
    let delays = 0;
    setRetrySleep(async () => {
      delays += 1;
      if (delays > 50) {
        target.stopNow();
      }
    });

    await target.run();

    expect(await remote.pushes()).toBe(1);
    const state = await target.state();
    expect(state?.reverting).toBeDefined();
    expect(state?.landed).toHaveLength(1);
  },
);

for (const pushError of [
  'fatal: the remote end hung up unexpectedly',
  'send-pack: unexpected disconnect while reading sideband packet',
  'Connection to github.com closed by remote host.',
]) {
  test(
    `a user whose revert push is cut off with "${pushError}" gets the revert pushed again`,
    { timeout: 60_000 },
    async (t) => {
      const { target, other, remote } = await failedChange(t, {
        firstPush: 'lost before the remote',
        offline: 0,
        pushError,
      });

      const report = await target.run();

      expect(report.halt).toBe(undefined);
      expect(await remote.pushes()).toBe(2);
      await expectReverted(target, other);
    },
  );
}

for (const { base, beforePush } of [
  { base: 'main stays put', beforePush: undefined },
  {
    base: 'main moves',
    beforePush: async (other: string) => {
      await git(other, 'pull', '-q', 'origin', 'main');
      await commit(other, `person-${await git(other, 'rev-parse', '--short', 'HEAD')}.txt`);
      await git(other, 'push', '-q', 'origin', 'main');
    },
  },
]) {
  test(
    `a user whose remote denies permission for the revert push while ${base} gets the refusal reported after one push`,
    { timeout: 60_000 },
    async (t) => {
      const { root, target, other, remote } = await failedChange(
        t,
        { firstPush: 'denied', offline: 0 },
        beforePush,
      );

      const report = await target.run();

      expect(report.outcome).toBe('needs-human');
      expect(await remote.pushes()).toBe(1);
      expect(await reverts(other)).toBe(0);
      expect(target.comments.at(-1) ?? '').toContain('Permission to acme/tool.git denied to bot.');
      expect(await git(root, 'worktree', 'list', '--porcelain')).not.toMatch(/^detached$/m);
    },
  );
}
