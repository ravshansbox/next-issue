import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type TestContext, test } from 'vitest';
import { isOnBase } from '../src/shared/git.mts';
import { clones, git } from './clones.mts';
import { harness, type Harness, HARNESS_COMMANDS } from './harness.mts';
import { landedNames, remoteMain, useGit } from './real-git.mts';

type Checked = { commit: string; worktree: string };

async function landing(t: TestContext) {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const target = await harness(t, { root: repo.root });
  useGit(target, async () => undefined);
  target.context.ports.isOnBase = isOnBase;
  return { target, other, checked: checkedCommit(target) };
}

function checkedCommit(target: Harness): Checked {
  const checked = { commit: '', worktree: '' };
  const runCheck = target.context.ports.runCheck;
  target.context.ports.runCheck = async (...args) => {
    const [command, worktree] = args;
    if (command === HARNESS_COMMANDS.lint) {
      checked.commit = await git(worktree, 'rev-parse', 'HEAD');
      checked.worktree = worktree;
    }
    return runCheck(...args);
  };
  return checked;
}

async function commitLater(worktree: string): Promise<void> {
  await writeFile(join(worktree, 'later.txt'), 'later\n');
  await git(worktree, 'add', 'later.txt');
  await git(worktree, 'commit', '-q', '-m', 'chore: later');
}

test('a user who adds a commit while the worker rereads the issue after the local checks gets only the checked commit on the base', async (t) => {
  const { target, other, checked } = await landing(t);
  const viewIssue = target.context.ports.viewIssue;
  let added = false;
  target.context.ports.viewIssue = async (...args) => {
    if (checked.commit !== '' && !added) {
      added = true;
      await commitLater(checked.worktree);
    }
    return viewIssue(...args);
  };
  const report = await target.run();
  expect(added).toBe(true);
  expect(report.outcome, report.reason).toBe('done');
  expect(await remoteMain(other)).toBe(checked.commit);
  expect(await landedNames(other)).not.toContain('later.txt');
});

for (const reported of ['success', 'failure'] as const) {
  test(`a user whose issue worktree gets a commit after the worker records the base push gets the checked commit landed, saved and checked by CI when git push reports ${reported}`, async (t) => {
    const { target, other, checked } = await landing(t);
    const { ports } = target.context;
    const pushToBase = ports.pushToBase;
    ports.pushToBase = async (...args) => {
      await commitLater(args[0]);
      const push = await pushToBase(...args);
      return reported === 'success' ? push : { pushed: false, error: 'connection reset' };
    };
    let saved: string[] | undefined;
    const waitForCiChecks = ports.waitForCiChecks;
    ports.waitForCiChecks = async (...args) => {
      saved = (await target.state())?.landed;
      return waitForCiChecks(...args);
    };
    const report = await target.run();
    expect(report.outcome, report.reason).toBe('done');
    expect(await remoteMain(other)).toBe(checked.commit);
    expect(saved).toStrictEqual([checked.commit]);
    expect(target.baseWaits).toStrictEqual([checked.commit]);
  });
}
