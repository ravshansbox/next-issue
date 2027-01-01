import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type TestContext, test } from 'vitest';
import { clones, git } from './clones.mts';
import { type Harness, harness, ISSUE, type Plan, roles } from './harness.mts';
import { landedNames, remoteMain, useGit } from './real-git.mts';

type Change = 'closes' | 'blocks';

function changeIssue(target: Harness, change: Change): () => void {
  const viewIssue = target.context.ports.viewIssue;
  let changed = false;
  target.context.ports.viewIssue = async (repo, number) => {
    const issue = await viewIssue(repo, number);
    if (!changed) {
      return issue;
    }
    return change === 'closes' ? { ...issue, open: false } : issue;
  };
  const openBlockers = target.context.ports.openBlockers;
  target.context.ports.openBlockers = async (repo, number) =>
    changed && change === 'blocks' ? ['#99'] : openBlockers(repo, number);
  return () => {
    changed = true;
  };
}

function duringLocalChecks(target: Harness, act: () => void): void {
  const runCheck = target.context.ports.runCheck;
  target.context.ports.runCheck = async (...args) => {
    act();
    return runCheck(...args);
  };
}

function duringFirstPush(target: Harness, act: () => void): void {
  const pushToBase = target.context.ports.pushToBase;
  let pushes = 0;
  target.context.ports.pushToBase = async (...args) => {
    pushes += 1;
    if (pushes === 1) {
      act();
    }
    return pushToBase(...args);
  };
}

function ownBranch(target: Harness): void {
  target.context.ports.issueBranches = async () => [{ name: '7', sha: 'abc1234' }];
}

function worktreeOf(target: Harness): Promise<string | undefined> {
  return target.context.ports.findWorktree(target.context.repo, ISSUE.number, '7');
}

test('a person who closes an issue during its local checks gets nothing pushed, the issue skipped and its state, worktree and branch removed', async (t) => {
  const target = await harness(t);
  ownBranch(target);
  duringLocalChecks(target, changeIssue(target, 'closes'));
  const report = await target.run();
  expect([report.outcome, report.reason]).toStrictEqual(['skipped', 'closed']);
  expect(target.landed).toStrictEqual([]);
  expect(target.closed).toStrictEqual([]);
  expect(await target.state()).toBe(undefined);
  expect(await worktreeOf(target)).toBe(undefined);
  expect(target.deleted).toContain('7');
});

test('a person who blocks an issue during its local checks gets nothing pushed, the issue skipped and its state, worktree and branch kept', async (t) => {
  const target = await harness(t);
  ownBranch(target);
  duringLocalChecks(target, changeIssue(target, 'blocks'));
  const report = await target.run();
  expect(report.outcome).toBe('skipped');
  expect(target.landed).toStrictEqual([]);
  expect(target.closed).toStrictEqual([]);
  expect(await target.state()).not.toBe(undefined);
  expect(await worktreeOf(target)).not.toBe(undefined);
  expect(target.deleted).toStrictEqual([]);
});

test('a person who blocks an issue midway keeps its uncommitted edits and, after the blocker closes, gets a later run to land the change from the saved state', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const before = await remoteMain(other);
  const first = await harness(t, { root: repo.root });
  useGit(first, async () => undefined);
  const block = changeIssue(first, 'blocks');
  const viewIssue = first.context.ports.viewIssue;
  let checked = false;
  let edit = '';
  duringLocalChecks(first, () => {
    checked = true;
    block();
  });
  first.context.ports.viewIssue = async (...args) => {
    const worktree = await worktreeOf(first);
    if (checked && worktree !== undefined) {
      edit = join(worktree, 'mine.txt');
      await writeFile(edit, 'mine\n');
    }
    return viewIssue(...args);
  };
  expect((await first.run()).outcome).toBe('skipped');
  expect(await remoteMain(other)).toBe(before);
  expect(existsSync(edit)).toBe(true);
  const waiting = await harness(t, {
    root: repo.root,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    blockers: ['#99'],
  });
  useGit(waiting, async () => undefined);
  expect((await waiting.run()).outcome).toBe('skipped');
  expect(roles(waiting)).toStrictEqual([]);
  expect(await remoteMain(other)).toBe(before);
  expect(await waiting.state()).not.toBe(undefined);
  expect(existsSync(edit)).toBe(true);
  const next = await harness(t, {
    root: repo.root,
    issue: { ...ISSUE, labels: ['status:in-review'] },
  });
  useGit(next, async () => undefined);
  const report = await next.run();
  expect(report.outcome, report.reason).toBe('done');
  expect(await landedNames(other)).toContain('implementer.txt');
  expect(roles(next)).not.toContain('implementer');
});

test('a user whose issue cannot be read after its local checks gets nothing pushed', async (t) => {
  const target = await harness(t);
  const viewIssue = target.context.ports.viewIssue;
  let checked = false;
  duringLocalChecks(target, () => {
    checked = true;
  });
  target.context.ports.viewIssue = async (...args) => {
    if (checked) {
      throw new Error('gh: HTTP 500');
    }
    return viewIssue(...args);
  };
  const report = await target.run();
  expect(report.outcome).not.toBe('done');
  expect(target.landed).toStrictEqual([]);
  expect(target.closed).toStrictEqual([]);
});

for (const change of ['closes', 'blocks'] as const) {
  test(`a person who ${change === 'closes' ? 'closes' : 'blocks'} an issue while its first push is rejected gets no second push and the issue skipped`, async (t) => {
    const target = await harness(t, { pushRejects: 1 });
    duringFirstPush(target, changeIssue(target, change));
    const report = await target.run();
    expect(report.outcome).toBe('skipped');
    expect(target.landed).toStrictEqual([]);
    expect(target.closed).toStrictEqual([]);
  });
}

test('a person who blocks an issue while its implementer works gets no issue branch pushed', async (t) => {
  const target = await harness(t);
  const block = changeIssue(target, 'blocks');
  const runAgent = target.context.ports.runAgent;
  target.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      block();
    }
    return runAgent(recorder, request);
  };
  expect((await target.run()).outcome).toBe('skipped');
  expect(target.pushed).toStrictEqual([]);
  expect(target.landed).toStrictEqual([]);
});

const AFTER_LANDING: Array<[string, Plan, string, number, number]> = [
  ['repaired', { baseChecks: ['fail', 'pass'] }, 'done', 2, 0],
  ['reverted', { baseChecks: ['fail', 'pass'], config: { maxCiFixes: 0 } }, 'needs-human', 1, 1],
];

async function landThenChange(t: TestContext, plan: Plan, change: Change): Promise<Harness> {
  const target = await harness(t, plan);
  duringFirstPush(target, changeIssue(target, change));
  return target;
}

for (const change of ['closes', 'blocks'] as const) {
  for (const [ending, plan, outcome, landed, reverts] of AFTER_LANDING) {
    test(`a person who ${change} an issue after its commit landed with failing checks still gets that commit ${ending}`, async (t) => {
      const target = await landThenChange(t, plan, change);
      const report = await target.run();
      expect(report.outcome, report.reason).toBe(outcome);
      expect(target.landed).toHaveLength(landed);
      expect(target.reverts).toHaveLength(reverts);
    });
  }
}
