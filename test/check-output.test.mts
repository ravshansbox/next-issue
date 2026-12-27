import { expect, type TestContext, test } from 'vitest';
import { pushToBase } from '../src/worker/git-land.mts';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { HARNESS_COMMANDS, type Harness, harness } from './harness.mts';
import {
  type Files,
  landedNames as landedFiles,
  pushBase,
  remoteMain,
  useGit,
  writeFiles,
} from './real-git.mts';

const CHECK = 'echo generated > generated.txt; echo changed >> a.txt; test -f fixed.txt';

async function checked(
  t: TestContext,
  check: string,
  fix: Files,
): Promise<{ target: Harness; other: string }> {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const target = await harness(t, {
    root: repo.root,
    config: {
      commands: {
        ...HARNESS_COMMANDS,
        format: 'true',
        typecheck: 'true',
        lint: check,
        testChanged: 'true',
      },
    },
  });
  useGit(target, (worktree) => writeFiles(worktree, fix));
  target.context.ports.runCheck = PORTS.runCheck;
  return { target, other };
}

test('a user whose check writes files and then passes after a fix gets only the fix and the change pushed to the base', async (t) => {
  const { target, other } = await checked(t, CHECK, { 'fixed.txt': 'fixed\n' });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(report.ciFixes).toBe(1);
  expect(await landedFiles(other)).toStrictEqual(['a.txt', 'fixed.txt', 'implementer.txt']);
  expect(await git(other, 'show', 'origin/main:a.txt')).toBe('a.txt');
});

test('a user whose check writes files and fails, and whose fixer changes nothing, gets the issue handed over with no fix commit after one check fix', async (t) => {
  const { target, other } = await checked(t, CHECK, {});
  const before = await remoteMain(other);
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('no fix commit');
  expect(report.ciFixes).toBe(1);
  expect(await remoteMain(other)).toBe(before);
});

test('a user whose checks pass after writing files, and whose push the base refuses, gets the change pushed on the next try with no file the check wrote', async (t) => {
  const { target, other } = await checked(
    t,
    'echo generated > generated.txt; echo changed >> a.txt',
    {},
  );
  let pushes = 0;
  target.context.ports.pushToBase = async (cwd, remote, base) => {
    pushes += 1;
    if (pushes === 1) {
      await pushBase(other, { 'moved.txt': 'moved\n' });
    }
    return pushToBase(cwd, remote, base);
  };
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(pushes).toBe(2);
  expect(await landedFiles(other)).toStrictEqual(['a.txt', 'implementer.txt', 'moved.txt']);
  expect(await git(other, 'show', 'origin/main:a.txt')).toBe('a.txt');
});
