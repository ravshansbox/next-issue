import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { newState } from '../src/shared/state.mts';
import { PORTS } from '../src/worker/ports.mts';
import { clones, commit, git } from './clones.mts';
import { type Harness, harness, ISSUE, roles } from './harness.mts';
import { landedFiles, pushBase, useGit } from './real-git.mts';

const CONFIG = {
  commands: {
    setup: 'true',
    format: 'true',
    typecheck: 'true',
    lint: 'true',
    testChanged: 'true',
  },
};

function useRealGit(target: Harness): void {
  useGit(target, async () => undefined);
  Object.assign(target.context.ports, {
    runSetup: PORTS.runSetup,
    runCheck: PORTS.runCheck,
    runFormat: PORTS.runFormat,
    pushBranch: PORTS.pushBranch,
    fastForwardBase: PORTS.fastForwardBase,
    deleteBranch: PORTS.deleteBranch,
    deleteRemoteBranch: PORTS.deleteRemoteBranch,
  });
}

async function approvedBranch(): Promise<{
  root: string;
  other: string;
  worktree: string;
  baseSeen: string;
  implementerHead: string;
}> {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const worktree = join(repo.root, '.worktrees', 'next-issue-7');
  await git(repo.root, 'worktree', 'add', '-q', '-b', '7', worktree);
  const implementerHead = await commit(worktree, 'implementer.txt');
  await git(worktree, 'push', '-q', 'origin', '7');
  const baseSeen = await git(other, 'rev-parse', 'HEAD');
  return { root: repo.root, other, worktree, baseSeen, implementerHead };
}

test('a user who adds a commit to an approved issue branch before the base moves sees the reviewer run on that commit before it lands', async (t) => {
  const { root, other, worktree, baseSeen, implementerHead } = await approvedBranch();
  const personHead = await commit(worktree, 'person.txt');
  await git(worktree, 'push', '-q', 'origin', '7');
  await pushBase(other, { 'framework.txt': 'a\n' });
  const issue = { ...ISSUE, labels: ['status:in-review'] };
  const saved = {
    ...newState(7, '7'),
    phase: 'approved' as const,
    title: 'Add a flag',
    approvedHead: implementerHead,
    branchHead: implementerHead,
    baseSeen,
  };
  const resumed = await harness(t, { root, saved, issue, config: CONFIG });
  useRealGit(resumed);
  const events: string[] = [];
  let reviewedPerson = '';
  let reviewedHead = '';
  let reviewedPersonAncestor = false;
  const pushToBase = resumed.context.ports.pushToBase;
  resumed.context.ports.pushToBase = async (...args) => {
    events.push('push');
    return pushToBase(...args);
  };
  const agent = resumed.context.ports.runAgent;
  resumed.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'reviewer') {
      events.push('reviewer');
      reviewedHead = await git(request.cwd, 'rev-parse', 'HEAD');
      reviewedPerson = await readFile(join(request.cwd, 'person.txt'), 'utf8');
      try {
        await git(request.cwd, 'merge-base', '--is-ancestor', personHead, 'HEAD');
        reviewedPersonAncestor = true;
      } catch {
        reviewedPersonAncestor = false;
      }
    }
    return agent(recorder, request);
  };

  const report = await resumed.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(roles(resumed)).toStrictEqual(['reviewer']);
  expect(events).toStrictEqual(['reviewer', 'push']);
  expect(reviewedHead).not.toBe(implementerHead);
  expect(reviewedPerson).toBe('person.txt\n');
  expect(reviewedPersonAncestor).toBe(true);
  const files = await landedFiles(other);
  expect(files['framework.txt']?.trim()).toBe('a');
  expect(files['person.txt']?.trim()).toBe('person.txt');
  expect(files['implementer.txt']?.trim()).toBe('implementer.txt');
});

test('a user who resumes an approved issue whose branch is unchanged after the base moves sees the change land without a new review', async (t) => {
  const { root, other, baseSeen, implementerHead } = await approvedBranch();
  await pushBase(other, { 'framework.txt': 'a\n' });
  const issue = { ...ISSUE, labels: ['status:in-review'] };
  const saved = {
    ...newState(7, '7'),
    phase: 'approved' as const,
    title: 'Add a flag',
    approvedHead: implementerHead,
    branchHead: implementerHead,
    baseSeen,
  };
  const resumed = await harness(t, { root, saved, issue, config: CONFIG });
  useRealGit(resumed);

  const report = await resumed.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(roles(resumed)).toStrictEqual([]);
  const files = await landedFiles(other);
  expect(files['framework.txt']?.trim()).toBe('a');
  expect(files['implementer.txt']?.trim()).toBe('implementer.txt');
});
