import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { commitAll, saveSetupOutput } from '../src/shared/git-commit.mts';
import { diff, remoteRef } from '../src/shared/git.mts';
import { squashOnto } from '../src/worker/git-land.mts';
import { clones, commit, git } from './clones.mts';
import { tempDir } from './temp-dir.mts';

async function submodule(ignore: string | null = 'all') {
  const dependency = await tempDir();
  await git(dependency, 'init', '-q', '-b', 'main');
  const before = await commit(dependency, 'old.txt');
  const { repo } = await clones();
  const { root } = repo;
  await git(root, 'config', 'user.name', 't');
  await git(root, 'config', 'user.email', 't@t');
  const vendor = join(root, 'vendor');
  await git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', dependency, 'vendor');
  if (ignore !== null) {
    await git(root, 'config', '-f', '.gitmodules', 'submodule.vendor.ignore', ignore);
    await git(root, 'add', '.gitmodules');
  }
  await git(root, 'commit', '-qm', 'Add dependency');
  return { dependency, before, root, vendor };
}

test('the worker commits a dependency bump when the implementer checks out a new submodule revision', async () => {
  const { dependency, root, vendor } = await submodule();
  const updated = await commit(dependency, 'new.txt');
  await git(vendor, 'fetch', '-q', 'origin', 'main');
  await git(vendor, 'checkout', '-q', '--detach', updated);

  expect(await commitAll(root, 'fix: update dependency', { format: async () => undefined })).toBe(
    true,
  );
  expect(await git(root, 'rev-parse', 'HEAD:vendor')).toBe(updated);
});

test.each([
  { setting: 'unset', ignore: null },
  { setting: 'none', ignore: 'none' },
  { setting: 'all', ignore: 'all' },
])(
  'the worker commits the staged revision and other parent edits when the implementer leaves the submodule checkout stale with ignore $setting',
  async ({ ignore }) => {
    const { dependency, before, root, vendor } = await submodule(ignore);
    await commit(root, 'changed.txt');
    const updated = await commit(dependency, 'new.txt');
    await git(vendor, 'fetch', '-q', 'origin', 'main');
    await git(root, 'update-index', '--cacheinfo', `160000,${updated},vendor`);
    await writeFile(join(root, 'changed.txt'), 'Changed by the implementer\n');
    await writeFile(join(root, 'untracked.txt'), 'Added by the implementer\n');
    expect(await git(vendor, 'rev-parse', 'HEAD')).toBe(before);

    expect(await commitAll(root, 'fix: update dependency', { format: async () => undefined })).toBe(
      true,
    );
    expect(await git(root, 'rev-parse', 'HEAD:vendor')).toBe(updated);
    expect(await git(root, 'show', 'HEAD:changed.txt')).toBe('Changed by the implementer');
    expect(await git(root, 'show', 'HEAD:untracked.txt')).toBe('Added by the implementer');

    await writeFile(join(root, 'fixed.txt'), 'Added by the fixer\n');
    expect(await commitAll(root, 'fix: address review')).toBe(true);
    expect(await git(root, 'rev-parse', 'HEAD:vendor')).toBe(updated);
  },
);

test('the worker keeps a newer submodule checkout when the implementer staged an older revision', async () => {
  const { dependency, root, vendor } = await submodule();
  const updated = await commit(dependency, 'new.txt');
  await git(vendor, 'fetch', '-q', 'origin', 'main');
  await git(vendor, 'checkout', '-q', '--detach', updated);
  await git(root, 'update-index', '--cacheinfo', `160000,${updated},vendor`);
  await git(vendor, 'config', 'user.name', 't');
  await git(vendor, 'config', 'user.email', 't@t');
  const newer = await commit(vendor, 'newer.txt');

  expect(await commitAll(root, 'fix: update dependency')).toBe(true);
  expect(await git(root, 'rev-parse', 'HEAD:vendor')).toBe(updated);
  expect(await git(vendor, 'rev-parse', 'HEAD')).toBe(newer);
});

test('the worker commits and keeps the staged revision when the implementer leaves a submodule edit that blocks its checkout', async () => {
  const { dependency, root, vendor } = await submodule();
  await writeFile(join(dependency, 'old.txt'), 'Updated upstream\n');
  await git(dependency, 'commit', '-qam', 'Update old.txt');
  const updated = await git(dependency, 'rev-parse', 'HEAD');
  await git(vendor, 'fetch', '-q', 'origin', 'main');
  await git(root, 'update-index', '--cacheinfo', `160000,${updated},vendor`);
  await writeFile(join(vendor, 'old.txt'), 'Uncommitted dependency edit\n');

  expect(await commitAll(root, 'fix: update dependency')).toBe(true);
  await writeFile(join(root, 'fixed.txt'), 'Added by the fixer\n');
  expect(await commitAll(root, 'fix: address review')).toBe(true);
  expect(await git(root, 'rev-parse', 'HEAD:vendor')).toBe(updated);
  expect(await readFile(join(vendor, 'old.txt'), 'utf8')).toBe('Uncommitted dependency edit\n');
});

test('the worker commits the staged revision when the implementer stages a submodule revision that cannot be fetched', async () => {
  const { root } = await submodule();
  const missing = '1'.repeat(40);
  await git(root, 'update-index', '--cacheinfo', `160000,${missing},vendor`);

  expect(await commitAll(root, 'fix: update dependency')).toBe(true);
  expect(await git(root, 'rev-parse', 'HEAD:vendor')).toBe(missing);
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

  expect(await git(root, 'show', 'HEAD:setup.txt')).toBe('Setup output');
  expect(await git(root, 'rev-parse', 'HEAD:vendor')).toBe(updated);
});

test('the worker leaves the parent commit unchanged when the implementer only edits files inside a submodule', async () => {
  const { root, vendor } = await submodule('none');
  const head = await git(root, 'rev-parse', 'HEAD');
  await writeFile(join(vendor, 'old.txt'), 'Uncommitted dependency edit\n');
  await writeFile(join(vendor, 'untracked.txt'), 'Untracked dependency file\n');

  expect(await git(root, 'status', '--porcelain')).toMatch(/^M vendor$/);
  expect(await commitAll(root, 'fix: update dependency')).toBe(false);
  expect(await git(root, 'rev-parse', 'HEAD')).toBe(head);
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
  expect({
    shown: patch.includes(`-Subproject commit ${before}\n+Subproject commit ${after}`),
    squashed,
  }).toStrictEqual({ shown: true, squashed: true });
  expect(await git(root, 'rev-parse', 'HEAD:vendor')).toBe(after);
  expect(await git(root, 'rev-parse', 'HEAD^')).toBe(await git(root, 'rev-parse', target));

  const head = await git(root, 'rev-parse', 'HEAD');
  expect(await squashOnto(root, head, 'fix: nothing', async () => undefined)).toBe(false);
  expect(await git(root, 'rev-parse', 'HEAD')).toBe(head);
});
