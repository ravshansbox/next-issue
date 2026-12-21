import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { commitAll, HookError } from '../src/shared/git-commit.mts';
import { addWorktree } from '../src/shared/worktree.mts';
import { clones, commit, git } from './clones.mts';
import { tempDir } from './temp-dir.mts';

test('the worker commits a staged submodule removal without re-adding the checkout left on disk', async () => {
  const dependency = await tempDir();
  await git(dependency, 'init', '-q', '-b', 'main');
  const original = await commit(dependency, 'dependency.txt');
  const {
    repo: { root },
  } = await clones();
  await git(root, 'config', 'user.name', 't');
  await git(root, 'config', 'user.email', 't@t');
  await git(root, '-c', 'protocol.file.allow=always', 'submodule', 'add', dependency, 'vendor');
  assert.equal(await commitAll(root, 'chore: add dependency'), true);
  assert.equal(await git(root, 'rev-parse', 'HEAD:vendor'), original);

  const vendor = join(root, 'vendor');
  const updated = await commit(vendor, 'updated.txt');
  assert.equal(await commitAll(root, 'chore: update dependency'), true);
  assert.equal(await git(root, 'rev-parse', 'HEAD:vendor'), updated);

  await git(root, 'rm', '--cached', 'vendor');
  await git(root, 'rm', '.gitmodules');
  assert.equal(await commitAll(root, 'chore: remove dependency', { format: async () => {} }), true);
  assert.equal(
    await git(root, 'ls-tree', '--name-only', 'HEAD', '--', 'vendor', '.gitmodules'),
    '',
  );
  assert.equal(await readFile(join(vendor, 'dependency.txt'), 'utf8'), 'dependency.txt\n');
});

test('the worker saves leftover edits without creating a commit or touching an untracked checkout', async () => {
  const {
    repo: { root },
  } = await clones();
  await git(root, 'config', 'user.name', 't');
  await git(root, 'config', 'user.email', 't@t');
  const head = await git(root, 'rev-parse', 'HEAD');
  const nested = join(root, 'nested');
  await git(root, 'init', '-q', '-b', 'main', nested);
  await commit(nested, 'nested.txt');

  assert.equal(await commitAll(root, 'chore: edits left in the worktree', { hooks: false }), false);
  assert.equal(await git(root, 'rev-parse', 'HEAD'), head);
  assert.equal(await readFile(join(nested, 'nested.txt'), 'utf8'), 'nested.txt\n');
});

test('the worker gets a hook error with the hook output when a pre-commit hook stops its commit', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  const hooks = join(path, '..', 'hooks');
  await mkdir(hooks, { recursive: true });
  await writeFile(join(hooks, 'pre-commit'), '#!/bin/sh\necho lint fails >&2\nexit 1\n');
  await chmod(join(hooks, 'pre-commit'), 0o755);
  await git(path, 'config', 'core.hooksPath', hooks);
  await git(path, 'config', 'user.name', 't');
  await git(path, 'config', 'user.email', 't@t');
  await writeFile(join(path, 'b.txt'), 'b\n');
  await assert.rejects(commitAll(path, 'a change'), (error) => {
    assert.ok(error instanceof HookError);
    assert.match(error.message, /lint fails/);
    return true;
  });
});

test('the worker gets a hook error with the hook output when a commit-msg hook stops its commit', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  const hooks = join(path, '..', 'hooks');
  await mkdir(hooks, { recursive: true });
  await writeFile(
    join(hooks, 'commit-msg'),
    '#!/bin/sh\ngrep -q "^fix:" "$1" || { echo bad subject >&2; exit 1; }\n',
  );
  await chmod(join(hooks, 'commit-msg'), 0o755);
  await git(path, 'config', 'core.hooksPath', hooks);
  await git(path, 'config', 'user.name', 't');
  await git(path, 'config', 'user.email', 't@t');
  await writeFile(join(path, 'b.txt'), 'b\n');
  await assert.rejects(commitAll(path, 'a change'), (error) => {
    assert.ok(error instanceof HookError);
    assert.match(error.message, /bad subject/);
    return true;
  });
  assert.equal(await commitAll(path, 'fix: a change'), true);
  assert.equal(await git(path, 'log', '-1', '--format=%s'), 'fix: a change');
});

test('the worker gets an error that is not a hook error when commit signing fails', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  await git(path, 'config', 'user.name', 't');
  await git(path, 'config', 'user.email', 't@t');
  await git(path, 'config', 'commit.gpgsign', 'true');
  await git(path, 'config', 'gpg.program', 'false');
  await writeFile(join(path, 'b.txt'), 'b\n');
  await assert.rejects(commitAll(path, 'a change'), (error) => {
    assert.ok(error instanceof Error);
    assert.ok(!(error instanceof HookError));
    assert.match(error.message, /sign/);
    return true;
  });
});

test('the worker gets an error that is not a hook error when git add fails', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  await writeFile(join(path, 'b.txt'), 'b\n');
  const index = await git(path, 'rev-parse', '--git-path', 'index.lock');
  await writeFile(resolve(path, index), '');
  await assert.rejects(commitAll(path, 'a change'), (error) => {
    assert.ok(error instanceof Error);
    assert.ok(!(error instanceof HookError));
    return true;
  });
});

test('the worker gets a hook error with the hook output when a prepare-commit-msg hook stops its commit', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  const hooks = join(path, '..', 'hooks');
  await mkdir(hooks, { recursive: true });
  await writeFile(
    join(hooks, 'prepare-commit-msg'),
    '#!/bin/sh\necho prepare rejects >&2\nexit 1\n',
  );
  await chmod(join(hooks, 'prepare-commit-msg'), 0o755);
  await git(path, 'config', 'core.hooksPath', hooks);
  await git(path, 'config', 'user.name', 't');
  await git(path, 'config', 'user.email', 't@t');
  await writeFile(join(path, 'b.txt'), 'b\n');
  await assert.rejects(commitAll(path, 'a change'), (error) => {
    assert.ok(error instanceof HookError);
    assert.match(error.message, /prepare rejects/);
    return true;
  });
});

test('the worker commits with no hooks and does not run prepare-commit-msg when hooks are false', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  const hooks = join(path, '..', 'hooks');
  await mkdir(hooks, { recursive: true });
  await writeFile(
    join(hooks, 'prepare-commit-msg'),
    '#!/bin/sh\ntouch "$(dirname "$0")/ran"\nexit 1\n',
  );
  await chmod(join(hooks, 'prepare-commit-msg'), 0o755);
  await git(path, 'config', 'core.hooksPath', hooks);
  await git(path, 'config', 'user.name', 't');
  await git(path, 'config', 'user.email', 't@t');
  await writeFile(join(path, 'b.txt'), 'b\n');
  assert.equal(await commitAll(path, 'chore: setup output', { hooks: false }), true);
  assert.equal(await git(path, 'log', '-1', '--format=%s'), 'chore: setup output');
  await assert.rejects(readFile(join(hooks, 'ran')), { code: 'ENOENT' });
});
