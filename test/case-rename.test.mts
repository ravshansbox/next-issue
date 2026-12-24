import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type TestContext } from 'vitest';
import { runChildren, stopRunChildren, withRunChildren } from '../src/shared/children.mts';
import {
  discardChanges,
  keepingIndexCase,
  restoreEdits,
  revision,
  saveEdits,
} from '../src/shared/git.mts';
import { commitAll } from '../src/shared/git-commit.mts';
import { startMerge } from '../src/worker/git-merge.mts';
import type { AgentRequest } from '../src/worker/agents.mts';
import type { Recorder } from '../src/worker/observe.mts';
import { clones, git } from './clones.mts';
import { harness } from './harness.mts';
import { type Files, pushBase, remoteMain, useGit } from './real-git.mts';

async function ignoringCheckout(): Promise<{ root: string; other: string }> {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  await mkdir(join(other, 'Components'));
  await pushBase(other, { '.gitignore': '*.log\n', 'Components/Button.txt': 'button\n' });
  await git(repo.root, 'pull', '-q');
  await writeFile(join(repo.root, 'Components', 'build.log'), 'ignored\n');
  return { root: repo.root, other };
}

async function committedNames(root: string): Promise<string[]> {
  await commitAll(root, 'feat: next', { hooks: false });
  return (await git(root, 'ls-files')).split('\n');
}

function renameFolder(root: string): Promise<void> {
  return rename(join(root, 'Components'), join(root, 'components'));
}

async function implement(
  t: TestContext,
  files: Files,
  change: (worktree: string) => Promise<void>,
  role = 'implementer',
): Promise<{ outcome: string; landed: string[] }> {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  await mkdir(join(other, 'Components'));
  await pushBase(other, files);
  const target = await harness(t, { root: repo.root });
  useGit(target, async () => undefined);
  const { ports } = target.context;
  const agent = ports.runAgent;
  ports.runAgent = async (recorder: Recorder, request: AgentRequest) => {
    const answer = await agent(recorder, request);
    if (request.name === role) {
      await change(request.cwd);
    }
    return answer;
  };
  const report = await target.run();
  const tree = await git(other, 'ls-tree', '-r', '--name-only', await remoteMain(other));
  return { outcome: report.outcome, landed: tree.split('\n') };
}

test('an implementer that changes only the letter case of a file name among other edits gets the rename landed', async (t) => {
  const { outcome, landed } = await implement(t, { 'Button.txt': 'button\n' }, (worktree) =>
    rename(join(worktree, 'Button.txt'), join(worktree, 'button.txt')),
  );
  expect(outcome).toBe('done');
  expect(landed).toEqual(['a.txt', 'button.txt', 'implementer.txt']);
});

test('an implementer whose only change is the letter case of a file name gets the rename landed', async (t) => {
  const { outcome, landed } = await implement(t, { 'Button.txt': 'button\n' }, async (worktree) => {
    await rm(join(worktree, 'implementer.txt'));
    await rename(join(worktree, 'Button.txt'), join(worktree, 'button.txt'));
  });
  expect(outcome).toBe('done');
  expect(landed).toEqual(['a.txt', 'button.txt']);
});

test('an implementer whose only change is the letter case of a folder name gets the rename landed', async (t) => {
  const { outcome, landed } = await implement(
    t,
    { 'Components/Button.txt': 'button\n' },
    async (worktree) => {
      await rm(join(worktree, 'implementer.txt'));
      await rename(join(worktree, 'Components'), join(worktree, 'components'));
    },
  );
  expect(outcome).toBe('done');
  expect(landed).toEqual(['a.txt', 'components/Button.txt']);
});

test('a reviewer that changes only the letter case of a file name does not get the rename landed', async (t) => {
  const { outcome, landed } = await implement(
    t,
    { 'Button.txt': 'button\n' },
    (worktree) => rename(join(worktree, 'Button.txt'), join(worktree, 'button.txt')),
    'reviewer',
  );
  expect(outcome).toBe('done');
  expect(landed).toEqual(['Button.txt', 'a.txt', 'implementer.txt']);
});

test('the harness merging a base folder rename beside ignored files does not commit the reverse rename', async () => {
  const { root, other } = await ignoringCheckout();
  await git(other, 'mv', 'Components', 'Renamed');
  await git(other, 'mv', 'Renamed', 'components');
  await git(other, 'commit', '-qm', 'rename');
  await git(other, 'push', '-q', 'origin', 'main');
  await startMerge(root, 'main', 'origin');
  await writeFile(join(root, 'more.txt'), 'more\n');
  expect(await committedNames(root)).toEqual([
    '.gitignore',
    'a.txt',
    'components/Button.txt',
    'more.txt',
  ]);
});

test('the harness stopped while merging a base folder rename beside ignored files does not commit the reverse rename', async () => {
  const { root, other } = await ignoringCheckout();
  await git(other, 'mv', 'Components', 'Renamed');
  await git(other, 'mv', 'Renamed', 'components');
  await git(other, 'commit', '-qm', 'rename');
  await git(other, 'push', '-q', 'origin', 'main');
  await git(root, 'fetch', '-q');
  const children = runChildren();
  await withRunChildren(children, () =>
    keepingIndexCase(root, async () => {
      await git(root, 'merge', '-q', 'origin/main');
      stopRunChildren(children);
    }),
  );
  expect(await committedNames(root)).toEqual(['.gitignore', 'a.txt', 'components/Button.txt']);
});

test('the harness discarding a folder rename beside ignored files does not commit it later', async () => {
  const { root } = await ignoringCheckout();
  await renameFolder(root);
  await discardChanges(root, await revision(root));
  await writeFile(join(root, 'more.txt'), 'more\n');
  expect(await committedNames(root)).toEqual([
    '.gitignore',
    'Components/Button.txt',
    'a.txt',
    'more.txt',
  ]);
});

test('the harness putting a folder rename back for an agent retry commits the new folder name', async () => {
  const { root } = await ignoringCheckout();
  await renameFolder(root);
  const edits = await saveEdits(root);
  await discardChanges(root, await revision(root));
  await restoreEdits(root, edits!);
  expect(await committedNames(root)).toEqual(['.gitignore', 'a.txt', 'components/Button.txt']);
});

test('the harness discards an agent turning a file into a folder that differs in letter case', async () => {
  const { root } = await ignoringCheckout();
  await rm(join(root, 'a.txt'));
  await mkdir(join(root, 'A.txt'));
  await writeFile(join(root, 'A.txt', 'b.txt'), 'b\n');
  await discardChanges(root, await revision(root));
  expect(await committedNames(root)).toEqual(['.gitignore', 'Components/Button.txt', 'a.txt']);
});
