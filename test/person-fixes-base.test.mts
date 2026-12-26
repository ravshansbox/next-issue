import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type TestContext } from 'vitest';
import type { CheckState } from '../src/worker/check-poll.mts';
import { isOnBase } from '../src/shared/git.mts';
import { clones, git } from './clones.mts';
import { harness, ISSUE } from './harness.mts';
import { landedFiles, pushBase, remoteMain, useGit, writeFiles } from './real-git.mts';

async function personFixesMain(t: TestContext, baseChecks: CheckState[]) {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const target = await harness(t, { root: repo.root, baseChecks });
  const fix = { 'lint.txt': 'fixed\n' };
  useGit(target, async (worktree) => {
    await writeFiles(worktree, fix);
    await pushBase(other, fix);
  });
  Object.assign(target.context.ports, { isOnBase });
  return { other, target };
}

async function revertByPerson(other: string): Promise<void> {
  await git(other, 'fetch', '-q', 'origin');
  await git(other, 'reset', '-q', '--hard', 'origin/main');
  await git(other, 'revert', '--no-edit', 'HEAD');
  await git(other, 'push', '-q', 'origin', 'main');
}

async function personPushesWhileFixerRepairs(
  t: TestContext,
  push: (other: string) => Promise<void>,
) {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const target = await harness(t, { root: repo.root, baseChecks: ['fail', 'pass'] });
  useGit(target, async (worktree) => {
    await writeFiles(worktree, { 'lint.txt': 'fixed\n' });
    await push(other);
  });
  Object.assign(target.context.ports, { isOnBase });
  return { repo, other, target };
}

async function mainSubjects(other: string): Promise<string[]> {
  const head = await remoteMain(other);
  return (await git(other, 'log', '--format=%s', head)).split('\n');
}

test('a user who pushes the same fix for the failed checks of a landed issue while its fixer works keeps the landed change on main and gets the issue closed once main passes', async (t) => {
  const { other, target } = await personFixesMain(t, ['fail', 'pass']);

  const report = await target.run();

  expect(await landedFiles(other)).toMatchObject({
    'implementer.txt': 'implementer',
    'lint.txt': 'fixed',
  });
  expect(await mainSubjects(other)).toStrictEqual(['base', 'fix: work on #7 (#7)', 'a.txt']);
  expect([report.outcome, report.reason]).toStrictEqual(['done', undefined]);
  expect(report.halt).toBe(undefined);
  expect(target.baseWaits.at(-1)).toBe(await remoteMain(other));
  expect(target.closed).toStrictEqual([7]);
  expect(target.labels.at(-1)!.label).toBe('status:done');
});

test('a user who pushes the same fix for the failed checks of a landed issue, after which main still fails, gets the landed change reverted and the issue handed over as an empty change', async (t) => {
  const { other, target } = await personFixesMain(t, ['fail', 'fail']);

  const report = await target.run();

  expect([report.outcome, report.reason]).toStrictEqual(['needs-human', 'empty change']);
  expect((await mainSubjects(other))[0]).toBe('revert: Add a flag (#7)');
  const files = await landedFiles(other);
  expect(files['lint.txt']).toBe('fixed');
  expect(files).not.toHaveProperty(['implementer.txt']);
  expect(target.closed).toStrictEqual([]);
});

test('a user whose GitHub call fails while an issue closes after a person pushed the same fix for its failed checks keeps the landed change on main', async (t) => {
  const { other, target } = await personFixesMain(t, ['fail', 'pass']);
  target.context.ports.closeIssue = async () => {
    throw new Error('GitHub is down');
  };

  const report = await target.run();

  expect(report.outcome).toBe('error');
  expect(await mainSubjects(other)).toStrictEqual(['base', 'fix: work on #7 (#7)', 'a.txt']);
});

test('a user who reverts a landed change by hand while its fixer removes it gets the issue handed over as an empty change instead of closed as done', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const target = await harness(t, { root: repo.root, baseChecks: ['fail', 'pass'] });
  useGit(target, async (worktree) => {
    await rm(join(worktree, 'implementer.txt'));
    await revertByPerson(other);
  });
  Object.assign(target.context.ports, { isOnBase });

  const report = await target.run();

  expect([report.outcome, report.reason]).toStrictEqual(['needs-human', 'empty change']);
  expect((await mainSubjects(other))[0]).toBe('Revert "fix: work on #7 (#7)"');
  expect(target.closed).toStrictEqual([]);
});

test('a user who reverts a landed change while its fixer repairs another file finds the issue open with the revert named, the repair kept off main and the run not halted', async (t) => {
  const { repo, other, target } = await personPushesWhileFixerRepairs(t, revertByPerson);

  const report = await target.run();

  expect([report.outcome, report.reason]).toStrictEqual(['needs-human', 'change reverted']);
  expect(report.halt).toBe(undefined);
  expect(target.closed).toStrictEqual([]);
  expect(target.labels.map(({ label }) => label)).not.toContain('status:done');
  expect(target.comments.at(-1)).toContain('reverted on main');
  expect((await target.state())?.landed).toBe(undefined);
  expect((await mainSubjects(other))[0]).toBe('Revert "fix: work on #7 (#7)"');
  expect(await landedFiles(other)).not.toHaveProperty(['lint.txt']);
  expect(await git(repo.root, 'show', '7:implementer.txt')).toBe('implementer');
  expect(await git(repo.root, 'show', '7:lint.txt')).toBe('fixed');
});

test('a user who retries an issue they reverted while its fixer repaired another file gets the change and the repair landed together and the issue closed', async (t) => {
  const { repo, other, target } = await personPushesWhileFixerRepairs(t, revertByPerson);
  expect((await target.run()).reason).toBe('change reverted');

  const retried = await harness(t, { root: repo.root, issue: { ...ISSUE, labels: [] } });
  useGit(retried, async () => undefined);
  Object.assign(retried.context.ports, { isOnBase });
  const report = await retried.run();

  expect([report.outcome, report.reason]).toStrictEqual(['done', undefined]);
  expect(retried.closed).toStrictEqual([7]);
  expect(await landedFiles(other)).toMatchObject({
    'implementer.txt': 'implementer',
    'lint.txt': 'fixed',
  });
});

test('a user who pushes an unrelated commit while the fixer repairs the failed checks of a landed issue gets the repair landed and the issue closed', async (t) => {
  const { other, target } = await personPushesWhileFixerRepairs(t, (clone) =>
    pushBase(clone, { 'person.txt': 'person\n' }),
  );

  const report = await target.run();

  expect([report.outcome, report.reason]).toStrictEqual(['done', undefined]);
  expect(report.halt).toBe(undefined);
  expect(target.closed).toStrictEqual([7]);
  expect(await landedFiles(other)).toMatchObject({
    'implementer.txt': 'implementer',
    'lint.txt': 'fixed',
    'person.txt': 'person',
  });
});
