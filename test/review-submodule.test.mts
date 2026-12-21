import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { commitAll, saveSetupOutput } from '../src/shared/git-commit.mts';
import { diff, remoteRef } from '../src/shared/git.mts';
import { squashOnto } from '../src/worker/git-land.mts';
import { clones, commit, git } from './clones.mts';
import { tempDir } from './temp-dir.mts';

async function submodule(ignore = 'all') {
  const dependency = await tempDir();
  await git(dependency, 'init', '-q', '-b', 'main');
  const before = await commit(dependency, 'old.txt');
  const { repo } = await clones();
  const { root } = repo;
  await git(root, 'config', 'user.name', 't');
  await git(root, 'config', 'user.email', 't@t');
  const vendor = join(root, 'vendor');
  await git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', dependency, 'vendor');
  await git(root, 'config', '-f', '.gitmodules', 'submodule.vendor.ignore', ignore);
  await git(root, 'add', '.gitmodules');
  await git(root, 'commit', '-qm', 'Add dependency');
  return { dependency, before, root, vendor };
}

test('the worker commits a dependency bump when the implementer checks out a new submodule revision', async () => {
  const { dependency, root, vendor } = await submodule();
  const updated = await commit(dependency, 'new.txt');
  await git(vendor, 'fetch', '-q', 'origin', 'main');
  await git(vendor, 'checkout', '-q', '--detach', updated);

  assert.equal(
    await commitAll(root, 'fix: update dependency', { format: async () => undefined }),
    true,
  );
  assert.equal(await git(root, 'rev-parse', 'HEAD:vendor'), updated);
});

test('the worker commits the revision the implementer staged despite a stale submodule checkout', async () => {
  const { dependency, before, root, vendor } = await submodule();
  const updated = await commit(dependency, 'new.txt');
  await git(vendor, 'fetch', '-q', 'origin', 'main');
  await git(root, 'update-index', '--cacheinfo', `160000,${updated},vendor`);
  assert.equal(await git(vendor, 'rev-parse', 'HEAD'), before);

  assert.equal(
    await commitAll(root, 'fix: update dependency', { format: async () => undefined }),
    true,
  );
  assert.equal(await git(root, 'rev-parse', 'HEAD:vendor'), updated);
});

test('the worker snapshots setup output without replacing the candidate dependency revision', async () => {
  const { dependency, root, vendor } = await submodule();
  const updated = await commit(dependency, 'new.txt');
  await git(vendor, 'fetch', '-q', 'origin', 'main');
  await git(root, 'update-index', '--cacheinfo', `160000,${updated},vendor`);
  await git(root, 'commit', '-qm', 'Update dependency');
  const candidate = await git(root, 'rev-parse', 'HEAD');
  await writeFile(join(root, 'setup.txt'), 'Setup output\n');

  await saveSetupOutput(root, candidate);

  assert.equal(await git(root, 'show', 'HEAD:setup.txt'), 'Setup output');
  assert.equal(await git(root, 'rev-parse', 'HEAD:vendor'), updated);
});

test('the worker leaves the parent commit unchanged when the implementer only edits files inside a submodule', async () => {
  const { root, vendor } = await submodule('none');
  const head = await git(root, 'rev-parse', 'HEAD');
  await writeFile(join(vendor, 'old.txt'), 'Uncommitted dependency edit\n');
  await writeFile(join(vendor, 'untracked.txt'), 'Untracked dependency file\n');

  assert.match(await git(root, 'status', '--porcelain'), /^M vendor$/);
  assert.equal(await commitAll(root, 'fix: update dependency'), false);
  assert.equal(await git(root, 'rev-parse', 'HEAD'), head);
});

test('the worker shows both submodule commits in review and squashes the update despite Git ignoring it', async () => {
  const { dependency, before, root, vendor } = await submodule();
  await git(root, 'push', '-q', 'origin', 'main');
  await git(root, 'checkout', '-qb', '7');
  await git(root, 'config', 'user.name', 't');
  await git(root, 'config', 'user.email', 't@t');

  const after = await commit(dependency, 'new.txt');
  await git(vendor, 'fetch', '-q', 'origin', 'main');
  await git(vendor, 'checkout', '-q', '--detach', after);
  await git(root, 'update-index', '--cacheinfo', `160000,${after},vendor`);
  await git(root, 'commit', '-qm', 'Update dependency');
  await writeFile(join(vendor, 'old.txt'), 'Uncommitted dependency edit\n');

  const patch = await diff(root, 'main', 'origin');
  const target = remoteRef('origin', 'main');
  const squashed = await squashOnto(root, target, 'fix: update dependency', async () => undefined);
  assert.deepEqual(
    {
      shown: patch.includes(`-Subproject commit ${before}\n+Subproject commit ${after}`),
      squashed,
    },
    { shown: true, squashed: true },
  );
  assert.equal(await git(root, 'rev-parse', 'HEAD:vendor'), after);
  assert.equal(await git(root, 'rev-parse', 'HEAD^'), await git(root, 'rev-parse', target));

  const head = await git(root, 'rev-parse', 'HEAD');
  assert.equal(await squashOnto(root, head, 'fix: nothing', async () => undefined), false);
  assert.equal(await git(root, 'rev-parse', 'HEAD'), head);
});
