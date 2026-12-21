import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { saveSetupOutput } from '../src/shared/git-commit.mts';
import { discardChanges } from '../src/shared/git.mts';
import { pushToBase, squashOnto } from '../src/worker/git-land.mts';
import { commitMerge, startMerge } from '../src/worker/git-merge.mts';
import { clones, commit, git } from './clones.mts';
import { tempDir } from './temp-dir.mts';

async function commitSharedFile(cwd: string, content: string): Promise<void> {
  await writeFile(join(cwd, 'shared.txt'), `${content}\n`);
  await git(cwd, 'commit', '-qm', content, '--', 'shared.txt');
}

for (const { updatedBy, conflict } of [
  { updatedBy: 'base', conflict: false },
  { updatedBy: 'issue', conflict: false },
  { updatedBy: 'base', conflict: true },
]) {
  test(`the worker lands issue and formatter edits with the ${updatedBy} submodule revision ${conflict ? 'after resolving a file conflict' : 'without conflicts'}`, async () => {
    const dependency = await tempDir();
    await git(dependency, 'init', '-q', '-b', 'main');
    await commit(dependency, 'old.txt');
    const {
      repo: { root },
      other,
    } = await clones();
    await git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', dependency, 'vendor');
    await git(root, 'config', 'user.name', 't');
    await git(root, 'config', 'user.email', 't@t');
    await git(root, 'config', 'submodule.recurse', 'false');
    if (conflict) await writeFile(join(root, 'shared.txt'), 'original\n');
    await git(root, 'add', '-A');
    await git(root, 'commit', '-qm', 'Add dependency');
    await git(root, 'push', '-q', 'origin', 'main');
    await git(root, 'checkout', '-qb', '7');
    await commit(root, 'issue.txt');
    if (conflict) await commitSharedFile(root, 'issue edit');

    const updated = await commit(dependency, 'new.txt');
    await git(other, 'pull', '-q', '--ff-only', 'origin', 'main');
    const updatedIn = updatedBy === 'base' ? other : root;
    await git(updatedIn, 'update-index', '--cacheinfo', `160000,${updated},vendor`);
    await git(updatedIn, 'commit', '-qm', 'Update dependency');
    await commit(other, 'base.txt');
    if (conflict) await commitSharedFile(other, 'base edit');
    await git(other, 'push', '-q', 'origin', 'main');

    const before = await git(root, 'rev-parse', 'HEAD');
    const { target, files } = await startMerge(root, 'main', 'origin');
    assert.deepEqual(files, conflict ? ['shared.txt'] : []);
    if (conflict) await writeFile(join(root, 'shared.txt'), 'resolved edit\n');
    assert.equal(await commitMerge(root, { before, target, files, branch: '7' }, 'Merge'), true);
    assert.equal(
      await squashOnto(root, target, 'fix: add issue file', async () => {
        await writeFile(join(root, 'issue.txt'), 'formatted issue\n');
      }),
      true,
    );
    assert.equal((await pushToBase(root, 'origin', 'main')).pushed, true);

    await git(other, 'pull', '-q', '--ff-only', 'origin', 'main');
    assert.equal(await git(other, 'show', 'HEAD:issue.txt'), 'formatted issue');
    if (conflict) assert.equal(await git(other, 'show', 'HEAD:shared.txt'), 'resolved edit');
    assert.equal(
      await git(other, 'rev-parse', 'HEAD:vendor'),
      updated,
      'landed submodule revision',
    );
  });
}

test('the worker lands an unrelated issue without restoring a submodule removed from the base', () =>
  landAfterSubmoduleRemoval(false));

test('the worker resolves a file conflict and lands without restoring a submodule removed from the base', () =>
  landAfterSubmoduleRemoval(true));

async function landAfterSubmoduleRemoval(conflict: boolean): Promise<void> {
  const dependency = await tempDir();
  await git(dependency, 'init', '-q', '-b', 'main');
  await commit(dependency, 'old.txt');
  const {
    repo: { root },
    other,
  } = await clones();
  await git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', dependency, 'vendor');
  await git(root, 'config', 'user.name', 't');
  await git(root, 'config', 'user.email', 't@t');
  await git(root, 'commit', '-qm', 'Add dependency');
  if (conflict) await commit(root, 'shared.txt');
  await git(root, 'push', '-q', 'origin', 'main');
  await git(root, 'checkout', '-qb', '7');
  await commit(root, 'issue.txt');
  if (conflict) await commitSharedFile(root, 'issue edit');

  await git(other, 'pull', '-q', '--ff-only', 'origin', 'main');
  await git(other, 'rm', '-q', 'vendor', '.gitmodules');
  await git(other, 'commit', '-qm', 'Remove dependency');
  if (conflict) await commitSharedFile(other, 'base edit');
  await git(other, 'push', '-q', 'origin', 'main');

  const before = await git(root, 'rev-parse', 'HEAD');
  const { target, files } = await startMerge(root, 'main', 'origin');
  assert.deepEqual(files, conflict ? ['shared.txt'] : []);
  if (conflict) await writeFile(join(root, 'shared.txt'), 'resolved edit\n');
  assert.equal(await commitMerge(root, { before, target, files, branch: '7' }, 'Merge'), true);
  await discardChanges(root, await git(root, 'rev-parse', 'HEAD'), '7');
  assert.equal(
    await squashOnto(root, target, 'fix: add issue file', async () => {
      await mkdir(join(root, 'formatted'));
      await writeFile(join(root, 'formatted', 'issue.txt'), 'formatter output\n');
    }),
    true,
  );
  const candidate = await git(root, 'rev-parse', 'HEAD');
  await writeFile(join(root, 'setup.txt'), 'setup output\n');
  await saveSetupOutput(root, candidate);
  const snapshot = await git(root, 'rev-parse', 'HEAD');
  await discardChanges(root, snapshot, '7', { discardSubmoduleEdits: true });
  assert.equal(await git(root, 'ls-tree', '--name-only', 'HEAD', '--', 'vendor'), '');
  assert.equal(await git(root, 'show', 'HEAD:setup.txt'), 'setup output');
  await discardChanges(root, candidate, '7');
  assert.equal((await pushToBase(root, 'origin', 'main')).pushed, true);

  await git(other, 'pull', '-q', '--ff-only', 'origin', 'main');
  assert.equal(await git(other, 'ls-tree', '--name-only', 'HEAD', '--', 'setup.txt'), '');
  assert.equal(await git(other, 'show', 'HEAD:issue.txt'), 'issue.txt');
  assert.equal(await git(other, 'show', 'HEAD:formatted/issue.txt'), 'formatter output');
  if (conflict) assert.equal(await git(other, 'show', 'HEAD:shared.txt'), 'resolved edit');
  assert.equal(await git(other, 'ls-tree', '--name-only', 'HEAD', '--', 'vendor'), '');
  assert.equal((await readFile(join(root, 'vendor', 'old.txt'), 'utf8')).trim(), 'old.txt');
}
