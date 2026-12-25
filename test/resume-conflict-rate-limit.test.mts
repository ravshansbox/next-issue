import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type TestContext, test } from 'vitest';
import { writeState } from '../src/shared/state.mts';
import { AccountError, type AgentRequest } from '../src/worker/agents.mts';
import { pushBranch } from '../src/worker/git-land.mts';
import type { Recorder } from '../src/worker/observe.mts';
import { clones, git } from './clones.mts';
import { type Harness, harness, ISSUE } from './harness.mts';
import { landedFiles, pushBase, useGit, writeFiles } from './real-git.mts';

type Interrupt = (target: Harness) => never;

const usageLimit: Interrupt = () => {
  throw new AccountError('fixer', 'rate_limit', 'usage limit reached');
};

const stopRun: Interrupt = (target) => {
  target.stopNow();
  throw new Error('The run stopped.');
};

const RESOLVED = { 'implementer.txt': 'implementer and base\n' };

async function conflictedLanding(t: TestContext, interrupt: Interrupt) {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const target = await harness(t, { root: repo.root });
  useGit(target, async (worktree, call) => {
    if (call === 1) {
      interrupt(target);
    }
    await writeFiles(worktree, RESOLVED);
  });
  const { ports } = target.context;
  ports.pushBranch = pushBranch;
  const agent = ports.runAgent;
  let moved = false;
  ports.runAgent = async (recorder: Recorder, request: AgentRequest) => {
    if (request.name === 'reviewer' && !moved) {
      moved = true;
      await pushBase(other, { 'implementer.txt': 'base\n' });
    }
    return agent(recorder, request);
  };
  const worktree = join(repo.root, '.worktrees', 'next-issue-7');
  return { root: repo.root, other, worktree, target };
}

test('a user whose conflict fixer hits a usage limit gets the approved change landed when the run resumes the issue', async (t) => {
  const { other, target } = await conflictedLanding(t, usageLimit);
  await expect(target.run()).rejects.toThrow(/rate_limit/);

  const report = await target.run();

  expect(report.reason).toBe(undefined);
  expect(report.outcome).toBe('done');
  expect(await landedFiles(other)).toMatchObject({ 'implementer.txt': 'implementer and base' });
});

test('a user who stops the run during the conflict fixer with the issue branch pushed gets the change landed by the next run', async (t) => {
  const { root, other, target } = await conflictedLanding(t, stopRun);
  expect((await target.run()).outcome).toBe('stopped');
  const resumed = await harness(t, { root });
  useGit(resumed, (worktree) => writeFiles(worktree, RESOLVED));
  resumed.context.ports.pushBranch = pushBranch;

  const report = await resumed.run();

  expect(report.reason).toBe(undefined);
  expect(report.outcome).toBe('done');
  expect(await landedFiles(other)).toMatchObject({ 'implementer.txt': 'implementer and base' });
});

test('a user whose setup command runs on an issue resumed after an interrupted conflict fixer sees no conflict markers in the files', async (t) => {
  const { worktree, target } = await conflictedLanding(t, usageLimit);
  await expect(target.run()).rejects.toThrow(/rate_limit/);
  const seen: string[] = [];
  const { ports } = target.context;
  const runSetup = ports.runSetup;
  ports.runSetup = async (...args) => {
    if (args[1] === worktree) {
      seen.push(await readFile(join(worktree, 'implementer.txt'), 'utf8'));
    }
    return runSetup(...args);
  };

  await target.run();

  expect(seen[0]).toBe('implementer\n');
  expect(seen.join('')).not.toContain('<<<<<<<');
});

test('a maintainer answering the hand-over of an issue left with an unfinished merge gets the change landed with no manual git command', async (t) => {
  const { root, other, target } = await conflictedLanding(t, usageLimit);
  await expect(target.run()).rejects.toThrow(/rate_limit/);
  const saved = await target.state();
  await writeState(target.context.repo, { ...saved!, handedOver: true });
  const answered = await harness(t, { root, issue: { ...ISSUE, labels: [] } });
  useGit(answered, (worktree) => writeFiles(worktree, RESOLVED));
  answered.context.ports.pushBranch = pushBranch;

  const report = await answered.run();

  expect(report.reason).toBe(undefined);
  expect(report.outcome).toBe('done');
  expect(await landedFiles(other)).toMatchObject({ 'implementer.txt': 'implementer and base' });
});
