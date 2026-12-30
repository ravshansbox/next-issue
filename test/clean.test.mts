import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { access, appendFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type TestContext, test } from 'vitest';
import { newState, STATE_DIR, writeState } from '../src/shared/state.mts';
import { packageVersion } from '../src/shared/version.mts';
import { workerPaths } from '../src/shared/worker-paths.mts';
import { startWorker } from '../src/worker/serve.mts';
import { commit, git } from './clones.mts';
import { DENIED, type FakeIssues, fakeIssues, type Issues } from './fake-gh.mts';
import { repository, serveBase, until } from './helpers.mts';
import { tempDir } from './temp-dir.mts';
import { connect, fakeRuns } from './worker-harness.mts';

const CLI = fileURLToPath(new URL('../src/cli.mts', import.meta.url));
const TERMINAL_STDIN = '--import=data:text/javascript,process.stdin.isTTY=true';
const LEFT_LABELS = ['status:todo', 'status:in-progress', 'status:in-review', 'status:needs-human'];

process.env.HOME = await tempDir();

type Clone = { root: string; served: string; labels: FakeIssues };

async function clone(
  t: TestContext,
  issues: Issues,
  labels: Record<number, string[]> = {},
  defaultBranch = 'main',
): Promise<Clone> {
  const labelsOf = await fakeIssues(t, issues, labels, defaultBranch);
  const served = await tempDir();
  await git(served, 'init', '-q', '-b', 'main');
  await git(served, 'commit', '-q', '--allow-empty', '-m', 'base');
  const root = await repository();
  await git(root, 'remote', 'add', 'origin', 'git@github.com:acme/clean.git');
  await serveBase(root, served);
  await appendFile(
    join(root, '.git/info/exclude'),
    [
      '.next-issue/',
      '.worktrees/',
      '.claude/skills/create-issue/',
      '.claude/skills/answer-hand-over/',
      '.agents/skills/create-issue/',
      '.agents/skills/answer-hand-over/',
      '',
    ].join('\n'),
  );
  await git(root, 'config', 'user.name', 't');
  await git(root, 'config', 'user.email', 't@t');
  await git(root, 'fetch', '-q', 'origin');
  await git(root, 'checkout', '-q', '-B', 'main', 'origin/main');
  return { root, served, labels: labelsOf };
}

function newCommit(cwd: string, message: string): Promise<string> {
  return git(cwd, 'commit-tree', '-p', 'main', '-m', message, 'main^{tree}');
}

async function branch(cwd: string, name: string, commit = 'main'): Promise<void> {
  await git(cwd, 'update-ref', `refs/heads/${name}`, commit);
}

async function branches(cwd: string): Promise<string[]> {
  return (await git(cwd, 'for-each-ref', '--format=%(refname:short)', 'refs/heads')).split('\n');
}

async function saveState(root: string, issue: number): Promise<void> {
  await writeState({ owner: 'acme', name: 'clean', root }, newState(issue, String(issue)));
}

function stateFile(root: string, issue: number): string {
  return join(root, STATE_DIR, `${issue}.json`);
}

async function issueWorktree(root: string, issue: number): Promise<string> {
  const path = join(root, '.worktrees', `next-issue-${issue}`);
  await git(root, 'worktree', 'add', '-q', '-B', String(issue), path, 'main');
  return path;
}

function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}

async function leftovers({ root }: Clone, issue: number) {
  const commit = await newCommit(root, `work on ${issue}`);
  await saveState(root, issue);
  const worktree = await issueWorktree(root, issue);
  await git(worktree, 'reset', '-q', '--hard', commit);
  await branch(root, `${issue}-dispute-1`);
  await branch(root, `${issue}-detached-abcdef0`);
  await branch(root, `${issue}-kept-abcdef0`);
  await git(root, 'push', '-q', 'origin', `${issue}:${issue}`);
  return { commit, worktree };
}

async function expectLeftovers({ root, served }: Clone, issue: number): Promise<void> {
  expect(await exists(stateFile(root, issue))).toBe(true);
  expect(await exists(join(root, '.worktrees', `next-issue-${issue}`))).toBe(true);
  expect(await branches(root)).toStrictEqual(
    expect.arrayContaining([
      `${issue}`,
      `${issue}-dispute-1`,
      `${issue}-detached-abcdef0`,
      `${issue}-kept-abcdef0`,
    ]),
  );
  expect(await branches(served)).toContain(`${issue}`);
}

async function startRun(t: TestContext, root: string) {
  const fake = fakeRuns();
  const { logPath: _logPath, ...paths } = workerPaths(root);
  const worker = (await startWorker({
    root,
    ...paths,
    version: await packageVersion(),
    runRepo: fake.runRepo,
  }))!;
  t.onTestFinished(async () => {
    await worker.close();
  });
  const client = await connect(t, paths.socketPath);
  client.send({ type: 'start', root });
  await client.next((value) => value.type === 'runs' && value.runs[root]?.status === 'running');
  return async (issue: number) => {
    fake.controls().onEvent!({ kind: 'issue.start', issue });
    await client.next((value) => value.type === 'runs' && value.runs[root]?.issues.length === 1);
  };
}

async function expectRemoved({ root, served }: Clone, issue: number): Promise<void> {
  expect(await exists(stateFile(root, issue))).toBe(false);
  expect(await exists(join(root, '.worktrees', `next-issue-${issue}`))).toBe(false);
  expect((await branches(root)).filter((name) => name.startsWith(`${issue}`))).toStrictEqual([]);
  expect(await branches(served)).not.toContain(`${issue}`);
}

function clean(t: TestContext, root: string, flags: string[] = [], terminal = false) {
  const child = spawn(
    process.execPath,
    [...(terminal ? [TERMINAL_STDIN] : []), CLI, 'clean', ...flags],
    { cwd: root, env: process.env },
  );
  t.onTestFinished(() => {
    child.kill('SIGKILL');
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  child.stdin.on('error', () => undefined);
  if (!terminal) {
    child.stdin.end();
  }
  let code: number | null | undefined;
  const exited = new Promise<number | null>((resolve) =>
    child.on('close', (exitCode) => {
      code = exitCode;
      resolve(exitCode);
    }),
  );
  return {
    output: () => output,
    exited,
    asked: () =>
      until(() => output.includes('?') || code !== undefined, 'the question').then(() =>
        expect(output).toContain('?'),
      ),
    answer: (text: string) => child.stdin.end(text),
  };
}

function lines(text: string, pattern: RegExp): string {
  return text
    .split('\n')
    .filter((line) => pattern.test(line))
    .join('\n');
}

test('a user who answers yes to clean sees every leftover of a closed issue listed, is asked once and gets all of them deleted', async (t) => {
  const target = await clone(t, { 1007: 'CLOSED' });
  const { commit } = await leftovers(target, 1007);

  const run = clean(t, target.root, [], true);
  await run.asked();
  await expectLeftovers(target, 1007);
  const listed = run.output();
  expect(listed).toContain('1007.json');
  expect(listed).toContain('.worktrees/next-issue-1007');
  expect(listed).toContain('1007-dispute-1');
  expect(listed).toContain('1007-detached-abcdef0');
  expect(listed).toContain('1007-kept-abcdef0');
  expect(lines(listed, /\b1007\b/)).toMatch(/origin|remote/i);
  expect(lines(listed, /not landed/)).toContain(commit.slice(0, 7));
  expect(lines(listed, /1007-dispute-1/)).not.toContain('not landed');
  run.answer('y\n');

  expect(await run.exited, run.output()).toBe(0);
  expect(run.output().match(/\?/g)).toHaveLength(1);
  await expectRemoved(target, 1007);
});

test('a user who answers anything but yes to clean keeps every listed leftover', async (t) => {
  const target = await clone(t, { 1007: 'CLOSED' });
  await leftovers(target, 1007);

  for (const answer of ['n\n', '\n', '']) {
    const run = clean(t, target.root, [], true);
    await run.asked();
    run.answer(answer);
    await run.exited;
    await expectLeftovers(target, 1007);
  }
});

async function commitIgnoreRules(root: string) {
  const ignore = join(root, '.gitignore');
  const exclude = join(root, '.git/info/exclude');
  await writeFile(ignore, '.next-issue/\n');
  await git(root, 'add', '.gitignore');
  await git(root, 'commit', '-qm', 'ignore local next-issue files');
  await writeFile(exclude, '# mine\n');
  return async () => {
    expect(await readFile(ignore, 'utf8')).toBe('.next-issue/\n');
    expect(await readFile(exclude, 'utf8')).toBe('# mine\n');
  };
}

test('a maintainer who declines clean keeps the tracked gitignore and the git exclude file unchanged', async (t) => {
  const target = await clone(t, { 1007: 'CLOSED' });
  const expectIgnoreRulesUntouched = await commitIgnoreRules(target.root);
  await leftovers(target, 1007);

  const run = clean(t, target.root, [], true);
  await run.asked();
  run.answer('n\n');

  expect(await run.exited, run.output()).toBe(0);
  expect(run.output()).toContain('nothing deleted');
  await expectIgnoreRulesUntouched();
});

test('a maintainer who runs clean --yes gets the leftovers deleted and keeps the tracked gitignore and the git exclude file unchanged', async (t) => {
  const target = await clone(t, { 1007: 'CLOSED' });
  const expectIgnoreRulesUntouched = await commitIgnoreRules(target.root);
  await leftovers(target, 1007);

  const run = clean(t, target.root, ['--yes']);

  expect(await run.exited, run.output()).toBe(0);
  await expectRemoved(target, 1007);
  await expectIgnoreRulesUntouched();
});

test('a user who runs clean --yes sees the list and gets it deleted without a question', async (t) => {
  const target = await clone(t, { 1007: 'CLOSED' });
  await leftovers(target, 1007);

  const run = clean(t, target.root, ['--yes']);

  expect(await run.exited, run.output()).toBe(0);
  expect(run.output()).toContain('1007-dispute-1');
  expect(run.output()).not.toContain('?');
  await expectRemoved(target, 1007);
});

test('a user who runs clean without --yes and without a terminal keeps every leftover and is told to use --yes', async (t) => {
  const target = await clone(t, { 1007: 'CLOSED' });
  await leftovers(target, 1007);

  const run = clean(t, target.root);
  await run.exited;

  expect(run.output()).toContain('--yes');
  await expectLeftovers(target, 1007);
});

test('a user who runs clean with leftovers of open issues only is told there is nothing to clean, is asked nothing and keeps them', async (t) => {
  const target = await clone(t, { 1008: 'OPEN' });
  await leftovers(target, 1008);

  const run = clean(t, target.root, [], true);

  expect(await run.exited, run.output()).toBe(0);
  expect(run.output()).toMatch(/nothing|no leftovers/i);
  expect(run.output()).not.toContain('?');
  await expectLeftovers(target, 1008);
});

test('a user who runs clean --yes gets the state file of a closed issue deleted when it is the only leftover', async (t) => {
  const target = await clone(t, { 1007: 'CLOSED' });
  await saveState(target.root, 1007);

  const run = clean(t, target.root, ['--yes']);

  expect(await run.exited, run.output()).toBe(0);
  expect(run.output()).toContain('1007.json');
  expect(await exists(stateFile(target.root, 1007))).toBe(false);
});

test('a user who runs clean --yes keeps the leftovers of open issues and branches that belong to no closed issue', async (t) => {
  const target = await clone(t, { 1007: 'CLOSED', 1008: 'OPEN' });
  await leftovers(target, 1007);
  await leftovers(target, 1008);
  await branch(target.root, 'release');
  await branch(target.root, '4242');

  const run = clean(t, target.root, ['--yes']);
  await run.exited;

  await expectRemoved(target, 1007);
  await expectLeftovers(target, 1008);
  expect(await branches(target.root)).toStrictEqual(expect.arrayContaining(['release', '4242']));
});

test('a user who runs clean --yes during a run keeps the leftovers of a closed issue that the run is working on', async (t) => {
  const target = await clone(t, { 1007: 'CLOSED', 1009: 'CLOSED' });
  await leftovers(target, 1007);
  await leftovers(target, 1009);
  const workOn = await startRun(t, target.root);
  await workOn(1007);

  const run = clean(t, target.root, ['--yes']);
  await run.exited;

  await expectLeftovers(target, 1007);
  await expectRemoved(target, 1009);
});

test('a user who runs clean --yes keeps a dirty worktree with its branch and branches checked out elsewhere and is told why', async (t) => {
  const target = await clone(t, { 1007: 'CLOSED', 1009: 'CLOSED', 1010: 'CLOSED' });
  const { root } = target;
  const dirty = await issueWorktree(root, 1007);
  await writeFile(join(dirty, 'unsaved.txt'), 'mine\n');
  await git(root, 'worktree', 'add', '-q', '-b', '1009', join(root, '.worktrees', 'mine'), 'main');
  await git(root, 'checkout', '-q', '-b', '1010');

  const run = clean(t, root, ['--yes']);

  expect(await run.exited, run.output()).toBe(0);
  expect(await exists(join(dirty, 'unsaved.txt'))).toBe(true);
  expect(await exists(join(root, '.worktrees', 'mine'))).toBe(true);
  expect(await branches(root)).toStrictEqual(expect.arrayContaining(['1007', '1009', '1010']));
  expect(run.output()).toMatch(/uncommitted/i);
  expect(run.output()).toMatch(/checked out/i);
  for (const name of [/next-issue-1007/, /\b1009\b/, /\b1010\b/]) {
    expect(run.output()).toMatch(name);
  }
});

test('a user whose submodule git config hides untracked files runs clean --yes and keeps the worktree of a closed issue with its untracked submodule file', async (t) => {
  const target = await clone(t, { 1007: 'CLOSED' });
  const { root } = target;
  const dependency = await tempDir();
  await git(dependency, 'init', '-q', '-b', 'main');
  await commit(dependency, 'dependency.txt');
  const worktree = await issueWorktree(root, 1007);
  await git(worktree, '-c', 'protocol.file.allow=always', 'submodule', 'add', dependency, 'vendor');
  await git(worktree, 'commit', '-qm', 'Add dependency');
  const vendor = join(worktree, 'vendor');
  await git(vendor, 'config', 'status.showUntrackedFiles', 'no');
  const unsaved = join(vendor, 'unsaved.txt');
  await writeFile(unsaved, 'unsaved\n');

  const run = clean(t, root, ['--yes']);
  await run.exited;

  expect(await exists(unsaved), run.output()).toBe(true);
  expect(await readFile(unsaved, 'utf8')).toBe('unsaved\n');
  expect(lines(run.output(), /next-issue-1007/), run.output()).toMatch(/kept /);
});

test('a user whose local and remote branches move after clean listed them keeps both and is told that they moved', async (t) => {
  const target = await clone(t, { 1007: 'CLOSED' });
  const { root, served } = target;
  await branch(root, '1007');
  await git(root, 'push', '-q', 'origin', '1007:1007');

  const run = clean(t, root, [], true);
  await run.asked();
  const local = await newCommit(root, 'local move');
  await branch(root, '1007', local);
  const remote = await newCommit(served, 'remote move');
  await branch(served, '1007', remote);
  run.answer('y\n');

  await run.exited;
  expect(await git(root, 'rev-parse', 'refs/heads/1007')).toBe(local);
  expect(await git(served, 'rev-parse', 'refs/heads/1007')).toBe(remote);
  expect(run.output()).toMatch(/moved/i);
});

async function detachedWorktree(root: string, issue: number): Promise<string> {
  const path = join(root, '.worktrees', `next-issue-${issue}`);
  await git(root, 'worktree', 'add', '-q', '--detach', path, 'main');
  return path;
}

test('a user who commits in a listed detached worktree before confirming clean keeps the worktree at the new commit and is told why', async (t) => {
  const target = await clone(t, { 1007: 'CLOSED' });
  const { root } = target;
  const worktree = await detachedWorktree(root, 1007);

  const run = clean(t, root, [], true);
  await run.asked();
  await git(worktree, 'commit', '-q', '--allow-empty', '-m', 'late work');
  const late = await git(worktree, 'rev-parse', 'HEAD');
  run.answer('y\n');

  expect(await run.exited, run.output()).toBe(0);
  expect(await exists(worktree), run.output()).toBe(true);
  expect(await git(worktree, 'rev-parse', 'HEAD')).toBe(late);
  expect(run.output()).toMatch(/kept worktree \.worktrees\/next-issue-1007.*: .*(moved|changed)/);
});

test('a user who detaches a listed worktree from its branch before confirming clean keeps the worktree and is told why', async (t) => {
  const target = await clone(t, { 1007: 'CLOSED' });
  const { root } = target;
  const worktree = await issueWorktree(root, 1007);
  const head = await git(worktree, 'rev-parse', 'HEAD');

  const run = clean(t, root, [], true);
  await run.asked();
  await git(worktree, 'checkout', '-q', '--detach');
  run.answer('y\n');

  expect(await run.exited, run.output()).toBe(0);
  expect(await exists(worktree), run.output()).toBe(true);
  expect(await git(worktree, 'rev-parse', 'HEAD')).toBe(head);
  expect(run.output()).toMatch(/kept worktree \.worktrees\/next-issue-1007.*: .*(moved|changed)/);
});

test('a user who confirms clean without touching a listed detached worktree gets it removed', async (t) => {
  const target = await clone(t, { 1007: 'CLOSED' });
  const { root } = target;
  const worktree = await detachedWorktree(root, 1007);

  const run = clean(t, root, [], true);
  await run.asked();
  run.answer('y\n');

  expect(await run.exited, run.output()).toBe(0);
  expect(await exists(worktree), run.output()).toBe(false);
});

test('a user who runs clean --yes keeps everything of an issue whose state GitHub refuses to give and sees the error', async (t) => {
  const target = await clone(t, { 1007: 'CLOSED', 1008: 'UNREADABLE' });
  await leftovers(target, 1007);
  await leftovers(target, 1008);

  const run = clean(t, target.root, ['--yes']);
  await run.exited;

  expect(run.output()).toContain(DENIED);
  await expectLeftovers(target, 1008);
  await expectRemoved(target, 1007);
});

test('a user whose remote refuses to delete a branch sees clean fail with the reason from git', async (t) => {
  const target = await clone(t, { 1007: 'CLOSED' });
  const { root, served } = target;
  await branch(root, '1007');
  await git(root, 'push', '-q', 'origin', '1007:1007');
  await writeFile(
    join(served, '.git/hooks/pre-receive'),
    '#!/bin/sh\necho "deletes are refused here" >&2\nexit 1\n',
    { mode: 0o755 },
  );

  const run = clean(t, root, ['--yes']);

  expect(await run.exited, run.output()).toBe(1);
  expect(run.output()).toContain('deletes are refused here');
  expect(await branches(served)).toContain('1007');
});

test('a user who runs clean --yes gets the upstream settings of a deleted branch removed with it', async (t) => {
  const target = await clone(t, { 1007: 'CLOSED' });
  const { root } = target;
  await git(root, 'branch', '-q', '--track', '1007', 'origin/main');

  const run = clean(t, root, ['--yes']);

  expect(await run.exited, run.output()).toBe(0);
  expect(await git(root, 'config', '--list')).not.toContain('branch.1007.');
});

test('a user who runs clean --yes keeps a branch that a worktree is rebasing and is told why', async (t) => {
  const target = await clone(t, { 1007: 'CLOSED' });
  const { root } = target;
  const worktree = await issueWorktree(root, 1007);
  await writeFile(join(worktree, 'file.txt'), 'issue\n');
  await git(worktree, 'add', 'file.txt');
  await git(worktree, 'commit', '-q', '-m', 'issue');
  await git(root, 'checkout', '-q', '-b', 'other');
  await writeFile(join(root, 'file.txt'), 'other\n');
  await git(root, 'add', 'file.txt');
  await git(root, 'commit', '-q', '-m', 'other');
  await expect(git(worktree, 'rebase', 'other')).rejects.toThrow();

  const run = clean(t, root, ['--yes']);

  expect(await run.exited, run.output()).toBe(0);
  expect(await branches(root)).toContain('1007');
  expect(lines(run.output(), /local branch 1007/)).toMatch(/kept .*checked out/);
});

test('a user whose worktree git cannot remove sees clean fail with the reason from git', async (t) => {
  const target = await clone(t, { 1007: 'CLOSED' });
  const { root } = target;
  const worktree = await issueWorktree(root, 1007);
  await git(root, 'worktree', 'lock', '--reason', 'kept on purpose', worktree);

  const run = clean(t, root, ['--yes']);

  expect(await run.exited, run.output()).toBe(1);
  expect(run.output()).toContain('kept on purpose');
  expect(await exists(worktree)).toBe(true);
});

test('a user who runs clean --yes sees the status labels of a closed issue listed and removed when they are the only leftover, while the done, machine and other labels and open issues keep theirs', async (t) => {
  const kept = ['status:done', 'machine:elsewhere', 'type: bug'];
  const target = await clone(
    t,
    { 1007: 'CLOSED', 1008: 'OPEN' },
    { 1007: [...LEFT_LABELS, ...kept], 1008: LEFT_LABELS },
  );

  const run = clean(t, target.root, ['--yes']);

  expect(await run.exited, run.output()).toBe(0);
  for (const label of LEFT_LABELS) {
    expect(run.output()).toContain(label);
  }
  expect(await target.labels(1007)).toStrictEqual(kept);
  expect(await target.labels(1008)).toStrictEqual(LEFT_LABELS);
});

test('a user who reopens a listed issue before confirming clean keeps all its leftovers and is told that it is open', async (t) => {
  const target = await clone(t, { 1007: 'CLOSED', 1009: 'CLOSED' }, { 1007: LEFT_LABELS });
  const { root } = target;
  await leftovers(target, 1007);
  await leftovers(target, 1009);

  const run = clean(t, root, [], true);
  await run.asked();
  await target.labels.setState(1007, 'OPEN');
  await writeState(
    { owner: 'acme', name: 'clean', root },
    { ...newState(1007, '1007'), title: 'reopened work' },
  );
  run.answer('y\n');

  expect(await run.exited, run.output()).toBe(0);
  await expectLeftovers(target, 1007);
  expect(await readFile(stateFile(root, 1007), 'utf8')).toContain('reopened work');
  expect(await target.labels(1007)).toStrictEqual(LEFT_LABELS);
  expect(lines(run.output(), /kept .*1007/), run.output()).toMatch(/: #1007 is open$/m);
  await expectRemoved(target, 1009);
});

test('a user whose listed issue no longer exists after they confirm clean keeps all its leftovers and is told that it no longer exists', async (t) => {
  const target = await clone(t, { 1007: 'CLOSED' }, { 1007: LEFT_LABELS });
  await leftovers(target, 1007);

  const run = clean(t, target.root, [], true);
  await run.asked();
  await target.labels.setState(1007, 'MISSING');
  run.answer('y\n');

  expect(await run.exited, run.output()).toBe(0);
  await expectLeftovers(target, 1007);
  expect(await target.labels(1007)).toStrictEqual(LEFT_LABELS);
  expect(lines(run.output(), /kept .*1007/), run.output()).toMatch(/: #1007 no longer exists$/m);
});

test('a user whose listed issue cannot be read after they confirm clean keeps all its leftovers, sees the error and gets exit code 1', async (t) => {
  const target = await clone(t, { 1007: 'CLOSED', 1009: 'CLOSED' }, { 1007: LEFT_LABELS });
  await leftovers(target, 1007);
  await leftovers(target, 1009);

  const run = clean(t, target.root, [], true);
  await run.asked();
  await target.labels.setState(1007, 'UNREADABLE');
  run.answer('y\n');

  expect(await run.exited, run.output()).toBe(1);
  expect(run.output()).toContain(DENIED);
  await expectLeftovers(target, 1007);
  expect(await target.labels(1007)).toStrictEqual(LEFT_LABELS);
  await expectRemoved(target, 1009);
});

test('a user whose run starts on a listed issue while clean deletes an earlier one keeps its leftovers and is told that a run is working on it', async (t) => {
  const target = await clone(t, { 1007: 'CLOSED', 1009: 'CLOSED' });
  const { root, served } = target;
  await leftovers(target, 1007);
  await leftovers(target, 1009);
  const workOn = await startRun(t, root);
  const signals = await tempDir();
  const reached = join(signals, 'reached');
  const release = join(signals, 'release');
  await writeFile(
    join(served, '.git/hooks/pre-receive'),
    `#!/bin/sh
read old new ref
[ "$ref" = refs/heads/1007 ] || exit 0
touch "${reached}"
timeout=600
while [ ! -e "${release}" ] && [ "$timeout" -gt 0 ]; do sleep 0.05; timeout=$((timeout - 1)); done
`,
    { mode: 0o755 },
  );

  const run = clean(t, root, ['--yes']);
  await until(() => existsSync(reached), 'clean to delete the branch of #1007');
  await workOn(1009);
  await writeFile(release, '');

  expect(await run.exited, run.output()).toBe(0);
  await expectRemoved(target, 1007);
  await expectLeftovers(target, 1009);
  expect(run.output()).toMatch(/kept .*: a run is working on #1009/);
});

test('a user whose state file of a closed issue changes before they confirm clean keeps the file and is told that it changed', async (t) => {
  const target = await clone(t, { 1007: 'CLOSED' });
  const { root } = target;
  await saveState(root, 1007);

  const run = clean(t, root, [], true);
  await run.asked();
  await writeState(
    { owner: 'acme', name: 'clean', root },
    { ...newState(1007, '1007'), title: 'newer work' },
  );
  run.answer('y\n');

  expect(await run.exited, run.output()).toBe(0);
  expect(await exists(stateFile(root, 1007)), run.output()).toBe(true);
  expect(await readFile(stateFile(root, 1007), 'utf8')).toContain('newer work');
  expect(run.output()).toMatch(/kept state file \.next-issue\/1007\.json: .*changed/);
});

test('a user who runs clean --yes with default branch 42 and closed issue 42 keeps the local and remote base while issue 43 loses its branches', async (t) => {
  const target = await clone(t, { 42: 'CLOSED', 43: 'CLOSED' }, {}, '42');
  const { root, served } = target;
  await git(served, 'branch', '42', 'main');
  await branch(root, '42');
  await leftovers(target, 43);

  const run = clean(t, root, ['--yes']);

  expect(await run.exited, run.output()).toBe(0);
  expect(await branches(root)).toContain('42');
  expect(await branches(served)).toContain('42');
  expect(run.output()).not.toContain('local branch 42');
  expect(run.output()).not.toContain('remote branch 42');
  await expectRemoved(target, 43);
});

test('a user who runs --help sees the clean command and its --yes option', async (t) => {
  const child = spawn(process.execPath, [CLI, '--help']);
  t.onTestFinished(() => {
    child.kill('SIGKILL');
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  await new Promise((resolve) => child.on('close', resolve));

  expect(output).toMatch(/^ {2}clean\b/m);
  expect(output).toContain('--yes');
});
