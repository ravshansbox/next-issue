import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type TestContext, test } from 'vitest';
import { isAncestor, revision, type Repo } from '../src/shared/git.mts';
import type { IssueState } from '../src/shared/state.mts';
import { pushBranch as pushBranchToRemote } from '../src/worker/git-land.mts';
import { clones, commit, git } from './clones.mts';
import { APPROVE, changes, harness } from './harness.mts';
import { useGit } from './real-git.mts';

type FailedSquashPush = {
  repo: Repo;
  other: string;
  saved: IssueState;
  oldHead: string;
  newHead: string;
};

async function stoppedAfterFailedSquashPush(t: TestContext): Promise<FailedSquashPush> {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const first = await harness(t, {
    root: repo.root,
    verdicts: [changes('The count is wrong.'), APPROVE],
  });
  useGit(first, async (worktree) => {
    await writeFile(join(worktree, 'fixer.txt'), 'fixer\n');
  });
  let failed = false;
  first.context.ports.pushBranch = async (cwd, remote, branch, expected) => {
    const head = await revision(cwd);
    if (!failed && expected !== '' && !(await isAncestor(cwd, expected, head))) {
      failed = true;
      return {
        pushed: false,
        error: 'fatal: unable to access the repository: Could not resolve host',
      };
    }
    return pushBranchToRemote(cwd, remote, branch, expected);
  };
  const runCheck = first.context.ports.runCheck;
  first.context.ports.runCheck = async (command, cwd, timeoutMs, tailChars) => {
    if (failed && command === first.context.config.commands.typecheck) {
      first.stopNow();
      throw new Error('The run stopped.');
    }
    return runCheck(command, cwd, timeoutMs, tailChars);
  };

  expect((await first.run()).outcome).toBe('stopped');
  const saved = (await first.state())!;
  await git(other, 'fetch', '-q', 'origin');
  const oldHead = await git(other, 'rev-parse', 'origin/7');
  const newHead = await git(repo.root, 'rev-parse', '7');
  expect(newHead).not.toBe(oldHead);
  return { repo, other, saved, oldHead, newHead };
}

async function resume(
  t: TestContext,
  setup: Pick<FailedSquashPush, 'repo' | 'saved'>,
): Promise<{
  resumed: Awaited<ReturnType<typeof harness>>;
  pushes: Array<{ branch: string; expected: string; head: string; pushed: boolean }>;
}> {
  const resumed = await harness(t, { root: setup.repo.root, saved: setup.saved });
  useGit(resumed, async () => undefined);
  const pushes: Array<{ branch: string; expected: string; head: string; pushed: boolean }> = [];
  resumed.context.ports.pushBranch = async (cwd, remote, branch, expected) => {
    const head = await revision(cwd);
    const result = await pushBranchToRemote(cwd, remote, branch, expected);
    pushes.push({ branch, expected, head, pushed: result.pushed });
    return result;
  };
  return { resumed, pushes };
}

test('a worker whose issue-branch push fails after the squash records both branch heads and retries the squashed branch on resume to land the change', async (t) => {
  const setup = await stoppedAfterFailedSquashPush(t);
  const savedText = await readFile(join(setup.repo.root, '.next-issue', '7.json'), 'utf8');
  const { resumed, pushes } = await resume(t, setup);

  const report = await resumed.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(pushes.some((push) => push.pushed && push.expected === setup.oldHead)).toBe(true);
  await git(setup.other, 'fetch', '-q', 'origin');
  const landed = await git(setup.other, 'rev-parse', 'origin/main');
  expect(await git(setup.other, 'rev-parse', 'origin/7')).toBe(landed);
  expect(resumed.baseWaits).toStrictEqual([landed]);
  const saved = JSON.parse(savedText) as Record<string, unknown>;
  delete saved.branchHead;
  delete saved.approvedHead;
  delete saved.testedHead;
  expect(JSON.stringify(saved)).toContain(setup.oldHead);
  expect(JSON.stringify(saved)).toContain(setup.newHead);
});

test('a worker whose remote issue branch gained a person commit after a failed squash push resumes with the push refused and leaves that commit on the remote', async (t) => {
  const setup = await stoppedAfterFailedSquashPush(t);
  await git(setup.other, 'fetch', '-q', 'origin');
  await git(setup.other, 'checkout', '-q', '-B', '7', 'origin/7');
  const personal = await commit(setup.other, 'person.txt');
  await git(setup.other, 'push', '-q', 'origin', '7');
  const mainBefore = await git(setup.other, 'rev-parse', 'origin/main');
  const { resumed, pushes } = await resume(t, setup);

  const report = await resumed.run();

  expect(report.outcome).not.toBe('done');
  expect(pushes.filter((push) => push.pushed)).toStrictEqual([]);
  await git(setup.other, 'fetch', '-q', 'origin');
  expect(await git(setup.other, 'rev-parse', 'origin/7')).toBe(personal);
  expect(await git(setup.other, 'rev-parse', 'origin/main')).toBe(mainBefore);
});

test('a worker whose local issue branch gained a commit after a failed squash push resumes without pushing it over the remote branch', async (t) => {
  const setup = await stoppedAfterFailedSquashPush(t);
  const worktree = join(setup.repo.root, '.worktrees', 'next-issue-7');
  expect(await commit(worktree, 'local.txt')).not.toBe(setup.newHead);
  await git(setup.other, 'fetch', '-q', 'origin');
  const mainBefore = await git(setup.other, 'rev-parse', 'origin/main');
  const { resumed, pushes } = await resume(t, setup);

  const report = await resumed.run();

  expect(report.outcome).not.toBe('done');
  expect(pushes.filter((push) => push.pushed)).toStrictEqual([]);
  await git(setup.other, 'fetch', '-q', 'origin');
  expect(await git(setup.other, 'rev-parse', 'origin/7')).toBe(setup.oldHead);
  expect(await git(setup.other, 'rev-parse', 'origin/main')).toBe(mainBefore);
});
