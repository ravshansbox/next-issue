import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, test } from 'vitest';
import { hostname, hostOf, repoArg } from '../src/shared/gh.mts';
import { commitAll } from '../src/shared/git-commit.mts';
import {
  currentBranch,
  detectRepo,
  diff,
  discardChanges,
  disputeBranches,
  fetchBase,
  isDirty,
  isLanded,
  latestSubject,
  parseRemote,
  restoreEdits,
  revision,
  saveEdits,
  setAside,
  uncommit,
} from '../src/shared/git.mts';
import { must } from '../src/shared/exec.mts';
import { addWorktree } from '../src/shared/worktree.mts';
import { clones, commit, git } from './clones.mts';
import { tempDir } from './temp-dir.mts';

test('the worker reads every remote form', () => {
  const expected = { host: 'github.com', owner: 'acme', name: 'tool' };
  expect(parseRemote('git@github.com:acme/tool.git')).toStrictEqual(expected);
  expect(parseRemote('git@github.com:acme/tool')).toStrictEqual(expected);
  expect(parseRemote('ssh://git@github.com/acme/tool.git')).toStrictEqual(expected);
  expect(parseRemote('https://github.com/acme/tool.git')).toStrictEqual(expected);
  expect(parseRemote('http://github.com/acme/tool\n')).toStrictEqual(expected);
});

test('the worker keeps the host of a GitHub Enterprise remote in every form', () => {
  const expected = { host: 'github.example.com', owner: 'acme', name: 'tool' };
  expect(parseRemote('git@github.example.com:acme/tool.git')).toStrictEqual(expected);
  expect(parseRemote('ssh://git@github.example.com:2222/acme/tool.git')).toStrictEqual(expected);
  expect(parseRemote('https://user@github.example.com/acme/tool.git')).toStrictEqual(expected);
  expect(parseRemote('https://github.example.com:8443/acme/tool')).toStrictEqual(expected);
  expect(parseRemote('acme@acme.ghe.com:acme/tool.git')).toStrictEqual({
    host: 'acme.ghe.com',
    owner: 'acme',
    name: 'tool',
  });
});

test('a user whose remote names an ssh host alias gets the real host of that alias', async (t) => {
  const { repo } = await clones();
  await git(repo.root, 'remote', 'add', 'work', 'git@github-work:acme/tool.git');
  const bin = await tempDir();
  await writeFile(
    join(bin, 'ssh'),
    '#!/bin/sh\n[ "$1 $2 $3" = "-G -- github-work" ] || exit 1\necho "user git"\necho "hostname github.example.com"\n',
    { mode: 0o755 },
  );
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.onTestFinished(() => {
    process.env.PATH = path;
  });
  const detected = await detectRepo(repo.root, 'work');
  expect(detected.host).toBe('github.example.com');
});

test('a user whose remote uses the ssh.github.com endpoint on port 443 gets gh calls on github.com', async () => {
  const { repo: clone } = await clones();
  await git(clone.root, 'remote', 'add', 'work', 'git@github.com:acme/tool.git');
  for (const url of [
    'ssh://git@ssh.github.com:443/acme/tool.git',
    'git@ssh.github.com:acme/tool.git',
    'ssh://git@SSH.GitHub.com:443/acme/tool',
  ]) {
    await git(clone.root, 'remote', 'set-url', 'work', url.trim());
    const repo = await detectRepo(clone.root, 'work');
    expect(repoArg(repo), url).toBe('github.com/acme/tool');
    expect(hostname(repo), url).toStrictEqual(['--hostname', 'github.com']);
    expect(hostOf(repo), url).toBe('github.com');
  }
});

test('a user whose ssh alias resolves to ssh.github.com gets gh calls on github.com', async (t) => {
  const { repo } = await clones();
  await git(repo.root, 'remote', 'add', 'work', 'git@gh-443:acme/tool.git');
  const bin = await tempDir();
  await writeFile(
    join(bin, 'ssh'),
    '#!/bin/sh\n[ "$1 $2 $3" = "-G -- gh-443" ] || exit 1\necho "user git"\necho "hostname ssh.github.com"\necho "port 443"\n',
    { mode: 0o755 },
  );
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.onTestFinished(() => {
    process.env.PATH = path;
  });
  const detected = await detectRepo(repo.root, 'work');
  expect(repoArg(detected)).toBe('github.com/acme/tool');
  expect(hostname(detected)).toStrictEqual(['--hostname', 'github.com']);
});

test('the worker refuses a remote of an unknown form', () => {
  expect(() => parseRemote('acme/tool')).toThrow(/Cannot parse/);
});

test('the worker gets the subject of the newest commit ahead of the base, and nothing on a branch that is not ahead', async () => {
  const { repo } = await clones();
  expect(await latestSubject(repo.root, 'main', 'origin')).toBe(undefined);
  await commit(repo.root, 'b.txt');
  await commit(repo.root, 'c.txt');
  expect(await latestSubject(repo.root, 'main', 'origin')).toBe('c.txt');
});

test('a user whose local branch is named origin/main gets the remote base tip for revision, diff and landed checks', async () => {
  const { repo, other } = await clones();
  await git(repo.root, 'branch', 'origin/main', await git(repo.root, 'rev-parse', 'HEAD'));
  const head = await commit(repo.root, 'head.txt');
  await git(repo.root, 'push', '-q', 'origin', 'main');
  await git(other, 'fetch', '-q', 'origin');
  await git(other, 'reset', '-q', '--hard', 'origin/main');
  const remoteTip = await commit(other, 'remote.txt');
  await git(other, 'push', '-q', 'origin', 'main');
  await git(repo.root, 'fetch', '-q', 'origin');
  expect(await git(repo.root, 'rev-parse', 'HEAD')).toBe(head);
  expect(await git(repo.root, 'rev-parse', await fetchBase(repo.root, 'main', 'origin'))).toBe(
    remoteTip,
  );
  expect(await diff(repo.root, 'main', 'origin')).toBe('');
  expect(await isLanded(repo.root, 'main', 'origin')).toBe(true);
});

test('the worker puts back a tracked file and removes a new one when it discards changes', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  const head = await revision(path);
  await writeFile(join(path, 'a.txt'), 'the reviewer wrote this\n');
  await writeFile(join(path, 'notes.md'), 'scratch\n');
  expect(await isDirty(path)).toBe(true);
  expect(await discardChanges(path, head)).toBe(true);
  expect(await isDirty(path)).toBe(false);
  expect(await readFile(join(path, 'a.txt'), 'utf8')).toBe('a.txt\n');
  expect(existsSync(join(path, 'notes.md'))).toBe(false);
  expect(await revision(path)).toBe(head);
});

test('the worker throws away a change that the index holds when it discards changes', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  const head = await revision(path);
  await writeFile(join(path, 'a.txt'), 'tampered\n');
  await git(path, 'add', 'a.txt');
  await writeFile(join(path, 'notes.md'), 'scratch\n');
  await git(path, 'add', 'notes.md');
  expect(await discardChanges(path, head)).toBe(true);
  expect(await isDirty(path)).toBe(false);
  expect(await readFile(join(path, 'a.txt'), 'utf8')).toBe('a.txt\n');
  expect(existsSync(join(path, 'notes.md'))).toBe(false);
  expect(await revision(path)).toBe(head);
});

test('the worker undoes a commit that the reviewer made when it discards changes', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  const head = await revision(path);
  await writeFile(join(path, 'a.txt'), 'the reviewer committed this\n');
  await git(path, 'commit', '-q', '-am', 'reviewer commit');
  expect(await isDirty(path)).toBe(false);
  expect(await discardChanges(path, head)).toBe(true);
  expect(await revision(path)).toBe(head);
  expect(await readFile(join(path, 'a.txt'), 'utf8')).toBe('a.txt\n');
});

test('the worker ends a merge whose resolution matches HEAD when it discards changes, so a later merge can start', async () => {
  const { repo, other } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  await git(path, 'config', 'user.name', 't');
  await git(path, 'config', 'user.email', 't@t');
  await writeFile(join(path, 'a.txt'), 'branch\n');
  await git(path, 'commit', '-q', '-am', 'branch');
  await writeFile(join(other, 'a.txt'), 'base\n');
  await git(other, 'commit', '-q', '-am', 'base');
  await git(other, 'push', '-q', 'origin', 'main');
  await git(path, 'fetch', '-q', 'origin');
  await git(path, 'merge', '--no-ff', '--no-commit', 'origin/main').catch(() => undefined);
  await git(path, 'checkout', 'HEAD', '--', 'a.txt');
  const head = await revision(path);
  expect(await discardChanges(path, head, '3')).toBe(true);
  await expect(git(path, 'rev-parse', '--quiet', '--verify', 'MERGE_HEAD')).rejects.toThrow();
});

test('the worker moves a commit of the fixer to another branch and leaves nothing for a later commit to sweep up', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  const head = await revision(path);
  const disputed = await commit(path, 'fixer.txt');
  await setAside(path, head, '3-dispute-1', '3');
  expect(await revision(path)).toBe(head);
  expect(await git(path, 'rev-parse', '3-dispute-1')).toBe(disputed);
  expect(existsSync(join(path, 'fixer.txt'))).toBe(false);
  expect(await commitAll(path, 'a later fix')).toBe(false);
});

test('the worker commits the tracked and untracked edits the fixer left, so a later checkout cannot lose them', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  await git(path, 'config', 'user.name', 't');
  await git(path, 'config', 'user.email', 't@t');
  const head = await revision(path);
  await writeFile(join(path, 'a.txt'), 'the fixer left this\n');
  await writeFile(join(path, 'new.txt'), 'a new file\n');
  expect(await commitAll(path, 'the edits of the fixer', { hooks: false })).toBe(true);
  expect(await isDirty(path)).toBe(false);
  expect(await git(path, 'rev-parse', 'HEAD~1')).toBe(head);
  expect(await git(path, 'show', 'HEAD:new.txt')).toBe('a new file');
  expect(await git(path, 'show', 'HEAD:a.txt')).toBe('the fixer left this');
  expect(await commitAll(path, 'nothing left', { hooks: false })).toBe(false);
});

test('a user whose git config hides untracked files still gets a new file of the reviewer thrown away', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  await git(path, 'config', 'status.showUntrackedFiles', 'no');
  const head = await revision(path);
  await writeFile(join(path, 'scratch.test.mts'), 'scratch\n');
  expect(await discardChanges(path, head)).toBe(true);
  expect(existsSync(join(path, 'scratch.test.mts'))).toBe(false);
});

test('a user whose git config hides untracked files gets an implementer change that only adds a new file committed', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  await git(path, 'config', 'status.showUntrackedFiles', 'no');
  await git(path, 'config', 'user.name', 't');
  await git(path, 'config', 'user.email', 't@t');
  await writeFile(join(path, 'new.txt'), 'a new file\n');
  expect(await commitAll(path, 'feat: add a new file')).toBe(true);
  expect(await git(path, 'show', 'HEAD:new.txt')).toBe('a new file');
});

test('a user whose git config hides untracked files still gets a new file of a disputing fixer saved', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  await git(path, 'config', 'status.showUntrackedFiles', 'no');
  await git(path, 'config', 'user.name', 't');
  await git(path, 'config', 'user.email', 't@t');
  await writeFile(join(path, 'new.txt'), 'a new file\n');
  expect(await commitAll(path, 'the edits of the fixer', { hooks: false })).toBe(true);
  expect(await git(path, 'show', 'HEAD:new.txt')).toBe('a new file');
});

test('the worker lists the dispute branches of one issue only', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  await git(path, 'branch', '3-dispute-1');
  await git(path, 'branch', '3-dispute-2');
  await git(path, 'branch', '30-dispute-1');
  expect(await disputeBranches(repo, '3')).toStrictEqual(['3-dispute-1', '3-dispute-2']);
});

test('the worker keeps an ignored file when it discards changes and reports a clean worktree', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  await writeFile(join(path, '.gitignore'), 'deps/\n');
  await git(path, 'add', '.gitignore');
  await git(path, 'commit', '-q', '-m', 'ignore deps');
  await mkdir(join(path, 'deps'));
  await writeFile(join(path, 'deps', 'pkg.txt'), 'installed\n');
  expect(await discardChanges(path, await revision(path))).toBe(false);
  expect(existsSync(join(path, 'deps', 'pkg.txt'))).toBe(true);
});

test('a user whose change adds an empty file finds the worktree clean after testChanged', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  await writeFile(join(path, '__init__.py'), '');
  await git(path, 'add', '__init__.py');
  await git(path, 'commit', '-q', '-m', 'add an empty file');
  const head = await revision(path);
  await uncommit(path, head);
  await discardChanges(path, head, '3');
  expect(await git(path, 'status', '--porcelain')).toBe('');
  expect(await discardChanges(path, head, '3')).toBe(false);
});

test('a reviewer that leaves the worktree on a detached HEAD gets branch 3 put back, so a later fixer commit moves branch 3', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  const before = await commit(path, 'implementer.txt');
  await git(path, 'checkout', '-q', '--detach', 'origin/main');
  expect(await discardChanges(path, before, '3')).toBe(true);
  expect(await git(path, 'branch', '--show-current')).toBe('3');
  expect(await revision(path)).toBe(before);
  const fixed = await commit(path, 'fixer.txt');
  expect(await git(path, 'rev-parse', '3')).toBe(fixed);
});

test('a reviewer that checks out another local branch leaves that branch where it was and gets branch 3 put back', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  const before = await commit(path, 'implementer.txt');
  await git(path, 'branch', 'other', 'origin/main');
  const other = await git(path, 'rev-parse', 'other');
  await git(path, 'checkout', '-q', 'other');
  expect(await discardChanges(path, before, '3')).toBe(true);
  expect(await git(path, 'rev-parse', 'other')).toBe(other);
  expect(await git(path, 'branch', '--show-current')).toBe('3');
  expect(await revision(path)).toBe(before);
});

test('a fixer commit made after a reviewer detached HEAD is still on branch 3 when the issue resumes', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  const before = await commit(path, 'implementer.txt');
  await git(path, 'checkout', '-q', 'HEAD~1');
  await discardChanges(path, before, '3');
  const fixed = await commit(path, 'fixer.txt');
  const { path: resumed } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  expect(await realpath(resumed)).toBe(await realpath(path));
  expect(await git(resumed, 'branch', '--show-current')).toBe('3');
  expect(await revision(resumed)).toBe(fixed);
  expect(existsSync(join(resumed, 'fixer.txt'))).toBe(true);
});

test('a run of issue 3 after a crash left its worktree on a detached HEAD with uncommitted files keeps those files on a 3-detached branch', async () => {
  const { repo } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  await git(path, 'config', 'user.name', 't');
  await git(path, 'config', 'user.email', 't@t');
  await commit(path, 'implementer.txt');
  await git(path, 'checkout', '-q', '--detach');
  await writeFile(join(path, 'implementer.txt'), 'unsaved\n');
  await writeFile(join(path, 'new.txt'), 'new\n');
  await addWorktree(repo, 3, '3', 'main', 'origin', false);
  const [aside] = (
    await git(repo.root, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/3-detached-*')
  ).split('\n');
  expect(aside).toBeTruthy();
  expect(await git(repo.root, 'show', `${aside}:implementer.txt`)).toBe('unsaved');
  expect(await git(repo.root, 'show', `${aside}:new.txt`)).toBe('new');
});

test('a user whose repository has a tag 45 is read as being on branch 45, and on no branch once HEAD is detached', async () => {
  const { repo } = await clones();
  await git(repo.root, 'checkout', '-q', '-b', '45');
  await git(repo.root, 'tag', '45');

  expect(await currentBranch(repo.root)).toBe('45');

  await git(repo.root, 'checkout', '-q', '--detach');

  expect(await currentBranch(repo.root)).toBeUndefined();
});

async function pathsOverArgumentLimit(root: string, group: string): Promise<string[]> {
  const limit = Number(await must('getconf', ['ARG_MAX']));
  const segment = group.repeat(200);
  const folder = join(segment, segment, segment);
  await mkdir(join(root, folder), { recursive: true });
  const count = Math.ceil(limit / join(folder, segment).length) + 1;
  return Array.from({ length: count }, (_, index) =>
    join(folder, `${String(index).padStart(6, '0')}${segment.slice(6)}`),
  );
}

async function writeAll(root: string, paths: string[], content: string): Promise<void> {
  for (const path of paths) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
}

async function contentsOf(root: string, paths: string[]): Promise<(string | undefined)[]> {
  return Promise.all(
    paths.map((path) =>
      existsSync(join(root, path)) ? readFile(join(root, path), 'utf8') : undefined,
    ),
  );
}

test('the worker restores every edit after discarding changes when the changed paths are longer than the argument limit', async () => {
  const { repo } = await clones();
  const special = [
    'with space.txt',
    'line\nbreak.txt',
    '*',
    ':colon.txt',
    ':(glob)**',
    ':100644 160000 example',
  ];
  const edited = [...(await pathsOverArgumentLimit(repo.root, 'e')), ...special];
  const deleted = [
    ...(await pathsOverArgumentLimit(repo.root, 'd')),
    ...special.map((path) => join('deleted', path)),
  ];
  const added = special.map((path) => join('added', path));
  await writeAll(repo.root, [...edited, ...deleted], 'before\n');
  await git(repo.root, 'add', '-A');
  await git(repo.root, 'commit', '-qm', 'many files');
  const head = await revision(repo.root);
  await writeAll(repo.root, [...edited, ...added], 'after\n');
  for (const path of deleted) {
    await rm(join(repo.root, path));
  }
  const status = await git(repo.root, 'status', '--porcelain', '--untracked-files=all');

  const edits = await saveEdits(repo.root);
  await discardChanges(repo.root, head);
  await restoreEdits(repo.root, edits!);

  expect(await git(repo.root, 'status', '--porcelain', '--untracked-files=all')).toBe(status);
  expect(await contentsOf(repo.root, [...edited, ...added])).toEqual(
    [...edited, ...added].map(() => 'after\n'),
  );
  expect(deleted.filter((path) => existsSync(join(repo.root, path)))).toEqual([]);
});

test('the harness putting edits back after an agent left a merge conflict in the index keeps the conflicted and force-added files', async () => {
  const { repo } = await clones();
  await writeFile(join(repo.root, '.gitignore'), '*.log\n');
  await git(repo.root, 'add', '.gitignore');
  await git(repo.root, 'commit', '-qm', 'ignore logs');
  await writeFile(join(repo.root, 'a.txt'), 'stashed\n');
  await git(repo.root, 'stash', '-q');
  await writeFile(join(repo.root, 'a.txt'), 'committed\n');
  await git(repo.root, 'commit', '-qam', 'change a');
  await expect(git(repo.root, 'stash', 'pop')).rejects.toThrow();
  await writeFile(join(repo.root, 'sample.log'), 'sample\n');
  await git(repo.root, 'add', '-f', 'sample.log');
  const head = await revision(repo.root);
  const conflicted = await readFile(join(repo.root, 'a.txt'), 'utf8');

  const edits = await saveEdits(repo.root);
  await discardChanges(repo.root, head);
  await restoreEdits(repo.root, edits!);

  expect(await readFile(join(repo.root, 'a.txt'), 'utf8')).toBe(conflicted);
  expect(await git(repo.root, 'ls-files', 'sample.log')).toBe('sample.log');
});

test('the harness putting edits back over more conflicted paths than the argument limit keeps the edits', async () => {
  const { repo } = await clones();
  const conflicted = await pathsOverArgumentLimit(repo.root, 'c');
  const head = await revision(repo.root);
  const blob = await git(repo.root, 'rev-parse', 'HEAD:a.txt');
  await must('git', ['update-index', '--index-info'], {
    cwd: repo.root,
    input: conflicted
      .flatMap((path) => [2, 3].map((stage) => `100644 ${blob} ${stage}\t${path}\n`))
      .join(''),
  });
  await writeFile(join(repo.root, 'a.txt'), 'edited\n');

  const edits = await saveEdits(repo.root);
  await discardChanges(repo.root, head);
  await restoreEdits(repo.root, edits!);

  expect(await readFile(join(repo.root, 'a.txt'), 'utf8')).toBe('edited\n');
});
