import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';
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
  expect(await commitAll(root, 'chore: add dependency')).toBe(true);
  expect(await git(root, 'rev-parse', 'HEAD:vendor')).toBe(original);

  const vendor = join(root, 'vendor');
  const updated = await commit(vendor, 'updated.txt');
  expect(await commitAll(root, 'chore: update dependency')).toBe(true);
  expect(await git(root, 'rev-parse', 'HEAD:vendor')).toBe(updated);

  await git(root, 'rm', '--cached', 'vendor');
  await git(root, 'rm', '.gitmodules');
  expect(await commitAll(root, 'chore: remove dependency', { format: async () => {} })).toBe(true);
  expect(await git(root, 'ls-tree', '--name-only', 'HEAD', '--', 'vendor', '.gitmodules')).toBe('');
  expect(await readFile(join(vendor, 'dependency.txt'), 'utf8')).toBe('dependency.txt\n');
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

  expect(await commitAll(root, 'chore: edits left in the worktree', { hooks: false })).toBe(false);
  expect(await git(root, 'rev-parse', 'HEAD')).toBe(head);
  expect(await readFile(join(nested, 'nested.txt'), 'utf8')).toBe('nested.txt\n');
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
  await expect(commitAll(path, 'a change')).rejects.toThrow(
    expect.toSatisfy((error) => {
      expect(error instanceof HookError).toBeTruthy();
      expect(error.message).toMatch(/lint fails/);
      return true;
    }),
  );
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
  await expect(commitAll(path, 'a change')).rejects.toThrow(
    expect.toSatisfy((error) => {
      expect(error instanceof HookError).toBeTruthy();
      expect(error.message).toMatch(/bad subject/);
      return true;
    }),
  );
  expect(await commitAll(path, 'fix: a change')).toBe(true);
  expect(await git(path, 'log', '-1', '--format=%s')).toBe('fix: a change');
});

test('the worker gets an error that is not a hook error when commit signing fails', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  await git(path, 'config', 'user.name', 't');
  await git(path, 'config', 'user.email', 't@t');
  await git(path, 'config', 'commit.gpgsign', 'true');
  await git(path, 'config', 'gpg.program', 'false');
  await writeFile(join(path, 'b.txt'), 'b\n');
  await expect(commitAll(path, 'a change')).rejects.toThrow(
    expect.toSatisfy((error) => {
      expect(error instanceof Error).toBeTruthy();
      expect(!(error instanceof HookError)).toBeTruthy();
      expect(error.message).toMatch(/sign/);
      return true;
    }),
  );
});

test('the worker gets an error that is not a hook error when git add fails', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  await writeFile(join(path, 'b.txt'), 'b\n');
  const index = await git(path, 'rev-parse', '--git-path', 'index.lock');
  await writeFile(resolve(path, index), '');
  await expect(commitAll(path, 'a change')).rejects.toThrow(
    expect.toSatisfy((error) => {
      expect(error instanceof Error).toBeTruthy();
      expect(!(error instanceof HookError)).toBeTruthy();
      return true;
    }),
  );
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
  await expect(commitAll(path, 'a change')).rejects.toThrow(
    expect.toSatisfy((error) => {
      expect(error instanceof HookError).toBeTruthy();
      expect(error.message).toMatch(/prepare rejects/);
      return true;
    }),
  );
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
  expect(await commitAll(path, 'chore: setup output', { hooks: false })).toBe(true);
  expect(await git(path, 'log', '-1', '--format=%s')).toBe('chore: setup output');
  await expect(readFile(join(hooks, 'ran'))).rejects.toThrow(
    expect.objectContaining({ code: 'ENOENT' }),
  );
});

const READS_COMMIT_EDITMSG =
  '#!/bin/sh\ngrep -q "^docs: " "$(git rev-parse --git-path COMMIT_EDITMSG)" || { echo bad subject >&2; exit 1; }\n';

const REWRITES_WORKTREE_MESSAGE = `#!/bin/sh
[ "$1" -ef "$(git rev-parse --git-path COMMIT_EDITMSG)" ] || { echo other message file >&2; exit 1; }
[ "$(head -n 1 "$1")" = "docs: add a guide" ] || { echo other message >&2; exit 1; }
echo "added by $(basename "$0")" >> "$1"
`;

async function worktreeWithMessageHooks(hookScripts: Record<string, string>): Promise<string> {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  const hooks = join(path, '..', 'hooks');
  await mkdir(hooks, { recursive: true });
  for (const [name, script] of Object.entries(hookScripts)) {
    await writeFile(join(hooks, name), script);
    await chmod(join(hooks, name), 0o755);
  }
  await git(path, 'config', 'core.hooksPath', hooks);
  await git(path, 'config', 'user.name', 't');
  await git(path, 'config', 'user.email', 't@t');
  await writeFile(join(path, 'guide.md'), 'guide\n');
  return path;
}

test('the worker commits a valid subject in a new worktree when the commit-msg hook reads COMMIT_EDITMSG, as commitlint --edit does', async () => {
  const path = await worktreeWithMessageHooks({ 'commit-msg': READS_COMMIT_EDITMSG });
  expect(await commitAll(path, 'docs: add a guide')).toBe(true);
});

test('the worker gets a hook error for a bad subject after a good commit when the commit-msg hook reads COMMIT_EDITMSG, as commitlint --edit does', async () => {
  const path = await worktreeWithMessageHooks({ 'commit-msg': READS_COMMIT_EDITMSG });
  await commitAll(path, 'docs: add a guide', { hooks: false });
  await writeFile(join(path, 'guide.md'), 'longer guide\n');
  await expect(commitAll(path, 'Bad subject')).rejects.toThrow(/bad subject/);
});

test('the worker passes the worktree COMMIT_EDITMSG to both message hooks and commits the message as they rewrite that file', async () => {
  const path = await worktreeWithMessageHooks({
    'prepare-commit-msg': REWRITES_WORKTREE_MESSAGE,
    'commit-msg': REWRITES_WORKTREE_MESSAGE,
  });
  expect(await commitAll(path, 'docs: add a guide')).toBe(true);
  expect(await git(path, 'log', '-1', '--format=%B')).toBe(
    'docs: add a guide\nadded by prepare-commit-msg\nadded by commit-msg',
  );
});
