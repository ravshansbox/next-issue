import { expect, test } from 'vitest';
import { PORTS } from '../src/worker/ports.mts';
import { type IssueState, writeState } from '../src/shared/state.mts';
import { clones, git } from './clones.mts';
import { harness, ISSUE, roles } from './harness.mts';
import { pushBase, remoteMain, useGit } from './real-git.mts';

function commands(setup: string, check: string) {
  return { setup, format: check, typecheck: check, lint: check, testChanged: check };
}

const COPY_SUMS = 'if [ -f deps.txt ]; then cat deps.txt > sums.txt; fi';

const GREP_CHECKS = commands(
  COPY_SUMS,
  'if git cat-file -e HEAD:deps.txt 2>/dev/null; then grep -q left-pad sums.txt; fi',
);

test('a user whose setup before the local checks writes a file that git does not ignore gets every check run on that file and the change landed without it', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const target = await harness(t, {
    root: repo.root,
    config: { commands: GREP_CHECKS },
  });
  useGit(target, async () => {});
  const { ports } = target.context;
  let setups = 0;
  ports.runSetup = async (command, cwd, timeoutMs) => {
    const result = await PORTS.runSetup(command, cwd, timeoutMs);
    setups += 1;
    if (setups === 1) {
      await pushBase(other, { 'deps.txt': 'left-pad\n' });
    }
    return result;
  };
  ports.runCheck = PORTS.runCheck;
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(report.ciFixes).toBe(0);
  const landed = await remoteMain(other);
  expect((await git(other, 'ls-tree', '--name-only', landed)).split('\n')).toStrictEqual([
    'a.txt',
    'deps.txt',
    'implementer.txt',
  ]);
});

test('a user whose run dies during a local check after the setup wrote a file that git does not ignore gets the change landed by the next run without that file', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const config = { commands: GREP_CHECKS };
  const first = await harness(t, { root: repo.root, config });
  useGit(first, async () => {});
  let setups = 0;
  first.context.ports.runSetup = async (command, cwd, timeoutMs) => {
    const result = await PORTS.runSetup(command, cwd, timeoutMs);
    setups += 1;
    if (setups === 1) {
      await pushBase(other, { 'deps.txt': 'left-pad\n' });
    }
    return result;
  };
  let killed: IssueState | undefined;
  let worktree = '';
  let sitting = '';
  first.context.ports.runCheck = async (command, cwd, timeoutMs, tailChars) => {
    if (setups < 3) {
      return PORTS.runCheck(command, cwd, timeoutMs, tailChars);
    }
    killed = await first.state();
    worktree = cwd;
    sitting = await git(cwd, 'rev-parse', 'HEAD');
    first.stopNow();
    return { code: 143, output: '', timedOut: false };
  };
  expect((await first.run()).outcome).toBe('stopped');
  await writeState(first.context.repo, killed!);
  await git(worktree, 'reset', '-q', '--hard', sitting);
  const resumed = await harness(t, {
    root: repo.root,
    config,
    issue: { ...ISSUE, labels: ['status:in-review'] },
  });
  useGit(resumed, async () => {});
  Object.assign(resumed.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  const report = await resumed.run();
  expect(report.outcome).toBe('done');
  const landed = await remoteMain(other);
  expect((await git(other, 'ls-tree', '--name-only', landed)).split('\n')).toStrictEqual([
    'a.txt',
    'deps.txt',
    'implementer.txt',
  ]);
});

test('a user whose base already holds the change and whose setup writes a tracked file gets the issue handed over as an empty change and nothing landed', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const target = await harness(t, {
    root: repo.root,
    config: { commands: commands('if [ -f implementer.txt ]; then date >> a.txt; fi', 'true') },
  });
  useGit(target, async () => {});
  const { ports } = target.context;
  let setups = 0;
  let before = '';
  ports.runSetup = async (command, cwd, timeoutMs) => {
    const result = await PORTS.runSetup(command, cwd, timeoutMs);
    setups += 1;
    if (setups === 1) {
      await pushBase(other, { 'implementer.txt': 'implementer\n' });
      before = await remoteMain(other);
    }
    return result;
  };
  ports.runCheck = PORTS.runCheck;
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('empty change');
  expect(await remoteMain(other)).toBe(before);
});

for (const [failing, when] of [
  [2, 'after the merge of main'],
  [3, 'before the local checks'],
] as const) {
  for (const [timedOut, reason, note] of [
    [false, 'setup failed', 'The setup command failed in the worktree'],
    [true, 'setup timeout', 'The setup command did not finish in 15 minutes'],
  ] as const) {
    test(`a user whose setup ${when} ends in ${reason} gets the issue handed over with a note naming that setup and nothing pushed`, async (t) => {
      const target = await harness(t);
      let setups = 0;
      target.context.ports.runSetup = async () => {
        setups += 1;
        return setups < failing ? { code: 0, stderr: '' } : { code: 1, stderr: '', timedOut };
      };
      const report = await target.run();
      expect(report.outcome).toBe('needs-human');
      expect(report.reason).toBe(reason);
      expect(setups).toBe(failing);
      expect(target.mergeAborts).toStrictEqual([]);
      expect(target.checks).toStrictEqual([{ command: 'npm run test', head: '1' }]);
      expect(target.landed).toStrictEqual([]);
      expect((target.comments.at(-1) ?? '').includes(`${note} ${when}.`)).toBeTruthy();
      expect(roles(target).includes('implementer')).toBeTruthy();
    });
  }
}
