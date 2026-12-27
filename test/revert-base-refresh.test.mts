import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { type IssueState, newState } from '../src/shared/state.mts';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { type Harness, harness, ISSUE } from './harness.mts';
import { landedFiles, useGit } from './real-git.mts';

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
    isOnBase: PORTS.isOnBase,
    baseMoved: PORTS.baseMoved,
    reapplyRevert: PORTS.reapplyRevert,
  });
}

type Mark = 'reverting' | 'reverted';

async function interruptedRevert(
  mark: Mark,
  moved: boolean,
): Promise<{
  root: string;
  other: string;
  saved: IssueState;
}> {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const initial = await git(other, 'rev-parse', 'HEAD');
  const worktree = join(repo.root, '.worktrees', 'next-issue-7');
  await git(repo.root, 'worktree', 'add', '-q', '-b', '7', worktree);
  await writeFile(join(worktree, 'implementer.txt'), 'implementer\n');
  await git(worktree, 'add', 'implementer.txt');
  await git(worktree, 'commit', '-q', '-m', 'feat: Add a flag (#7)');
  const landed = await git(worktree, 'rev-parse', 'HEAD');
  await git(worktree, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  await writeFile(join(worktree, 'fixer.txt'), 'fixed\n');
  await git(worktree, 'add', 'fixer.txt');
  await git(worktree, 'commit', '-q', '-m', 'fix: repair main (#7)');
  const fix = await git(worktree, 'rev-parse', 'HEAD');
  await git(worktree, 'push', '-q', 'origin', '7');
  await git(other, 'fetch', '-q', 'origin');
  await git(other, 'reset', '-q', '--hard', 'origin/main');
  await git(other, 'revert', '--no-edit', landed);
  const reverted = await git(other, 'rev-parse', 'HEAD');
  if (moved) {
    await writeFile(join(other, 'framework.txt'), 'a\n');
    await git(other, 'add', 'framework.txt');
    await git(other, 'commit', '-q', '-m', 'base');
  }
  await git(other, 'push', '-q', 'origin', 'main');
  const current = await git(other, 'rev-parse', 'HEAD');
  const saved: IssueState = {
    ...newState(7, '7'),
    phase: mark === 'reverting' ? 'approved' : 'review',
    title: mark === 'reverting' ? 'fix: repair main' : 'Add a flag',
    ciFixes: 1,
    branchHead: fix,
    baseSeen: moved ? initial : current,
    halted: true,
    ...(mark === 'reverting'
      ? { changeTitle: 'Add a flag', landed: [landed], reverting: reverted, approvedHead: fix }
      : { reverted, approvedHead: fix }),
  };
  return { root: repo.root, other, saved };
}

for (const mark of ['reverting', 'reverted'] as const) {
  test(`a user who resumes an issue whose revert was pushed with state.${mark} on a moved base gets the original change put back on the branch, and the next retry lands it with the fix`, async (t) => {
    const { root, other, saved } = await interruptedRevert(mark, true);
    const retried = await harness(t, {
      root,
      saved,
      issue: { ...ISSUE, labels: [] },
      config: CONFIG,
    });
    useRealGit(retried);
    const report = await retried.run();
    expect(report.outcome).toBe('needs-human');
    expect(report.reason).toBe('revert stopped');
    expect(retried.closed).toStrictEqual([]);
    expect(await git(root, 'show', '7:implementer.txt')).toBe('implementer');
    expect(await git(root, 'show', '7:fixer.txt')).toBe('fixed');

    const retry = await harness(t, {
      root,
      saved: (await retried.state())!,
      issue: { ...ISSUE, labels: [] },
      config: CONFIG,
    });
    useRealGit(retry);
    const done = await retry.run();
    expect(done.outcome, done.reason).toBe('done');
    expect(retry.closed).toStrictEqual([7]);
    const files = await landedFiles(other);
    expect(files['implementer.txt']).toBe('implementer');
    expect(files['fixer.txt']).toBe('fixed');
    expect(files['framework.txt']).toBe('a');
  });

  test(`a user who resumes an issue whose revert was pushed with state.${mark} on an unchanged base gets the original change put back on the branch as before`, async (t) => {
    const { root, saved } = await interruptedRevert(mark, false);
    const retried = await harness(t, {
      root,
      saved,
      issue: { ...ISSUE, labels: [] },
      config: CONFIG,
    });
    useRealGit(retried);
    const report = await retried.run();
    expect(report.outcome).toBe('needs-human');
    expect(report.reason).toBe('revert stopped');
    expect(retried.closed).toStrictEqual([]);
    expect(await git(root, 'show', '7:implementer.txt')).toBe('implementer');
    expect(await git(root, 'show', '7:fixer.txt')).toBe('fixed');
  });
}
