import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { abortMerge, commitMerge, type Merge, startMerge } from '../src/worker/git-merge.mts';
import { isDirty, revision } from '../src/shared/git.mts';
import { addWorktree } from '../src/shared/worktree.mts';
import { clones, commit, git } from './clones.mts';

function merge(before: string, files: string[], target = 'origin/main'): Merge {
  return { before, target, files, branch: '3' };
}

async function diverged(): Promise<{ path: string; base: string }> {
  const { repo, other } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  await git(path, 'config', 'user.name', 't');
  await git(path, 'config', 'user.email', 't@t');
  await writeFile(join(path, 'a.txt'), 'branch\n');
  await git(path, 'commit', '-q', '-am', 'branch');
  return { path, base: other };
}

test('the worker merges a base that git can merge cleanly and commits it with both parents', async () => {
  const { path, base } = await diverged();
  await commit(base, 'b.txt');
  await git(base, 'push', '-q', 'origin', 'main');
  const head = await revision(path);
  const started = (await startMerge(path, 'main', 'origin'))!;
  expect(started).toStrictEqual({
    target: await git(path, 'rev-parse', 'origin/main'),
    files: [],
    unmarked: [],
  });
  expect(await commitMerge(path, merge(head, []), 'chore: merge origin/main')).toBe(true);
  expect(await git(path, 'log', '-1', '--format=%s')).toBe('chore: merge origin/main');
  expect(await git(path, 'rev-parse', 'HEAD^1')).toBe(head);
  expect(await git(path, 'rev-parse', 'HEAD^2')).toBe(await git(path, 'rev-parse', 'origin/main'));
  expect(await isDirty(path)).toBe(false);
});

test('the worker preserves a user’s ignored settings when merging a base that starts tracking them', async () => {
  const { path, base } = await diverged();
  await writeFile(join(path, '.gitignore'), 'settings.json\n');
  await git(path, 'add', '.gitignore');
  await git(path, 'commit', '-qm', 'ignore local settings');
  const file = join(path, 'settings.json');
  const settings = '{"port": 4321}\n';
  await writeFile(file, settings);
  await git(path, 'check-ignore', 'settings.json');
  await commit(base, 'settings.json');
  await git(base, 'push', '-q', 'origin', 'main');

  const failure = (await startMerge(path, 'main', 'origin').catch((error: unknown) => error))!;
  expect(await readFile(file, 'utf8')).toBe(settings);
  expect(String(failure)).toMatch(/settings\.json/);
});

test('the worker preserves an ignored file under a folder that the base replaces with a tracked file', async () => {
  const { path, base } = await diverged();
  await writeFile(join(path, '.gitignore'), 'settings/\n');
  await git(path, 'add', '.gitignore');
  await git(path, 'commit', '-qm', 'ignore local settings');
  const file = join(path, 'settings', 'local.json');
  const settings = '{"port": 4321}\n';
  await mkdir(join(path, 'settings'), { recursive: true });
  await writeFile(file, settings);
  await git(path, 'check-ignore', 'settings/local.json');
  await writeFile(join(base, 'settings'), 'upstream\n');
  await git(base, 'add', 'settings');
  await git(base, 'commit', '-qm', 'add settings');
  await git(base, 'push', '-q', 'origin', 'main');

  const failure = (await startMerge(path, 'main', 'origin').catch((error: unknown) => error))!;
  expect(await readFile(file, 'utf8')).toBe(settings);
  expect(String(failure)).toMatch(/settings\/local\.json/);
});

test('the worker preserves an ignored file that the base replaces with a tracked folder', async () => {
  const { path, base } = await diverged();
  await writeFile(join(path, '.gitignore'), 'settings\n');
  await git(path, 'add', '.gitignore');
  await git(path, 'commit', '-qm', 'ignore local settings');
  const file = join(path, 'settings');
  const settings = '{"port": 4321}\n';
  await writeFile(file, settings);
  await git(path, 'check-ignore', 'settings');
  await mkdir(join(base, 'settings'), { recursive: true });
  await writeFile(join(base, 'settings', 'local.json'), 'upstream\n');
  await git(base, 'add', 'settings');
  await git(base, 'commit', '-qm', 'add settings');
  await git(base, 'push', '-q', 'origin', 'main');

  const failure = (await startMerge(path, 'main', 'origin').catch((error: unknown) => error))!;
  expect(await readFile(file, 'utf8')).toBe(settings);
  expect(String(failure)).toMatch(/settings/);
});

test('the worker lists the conflicted files of a merge and refuses to commit them while they hold conflict markers', async () => {
  const { path, base } = await diverged();
  await writeFile(join(base, 'a.txt'), 'base\n');
  await git(base, 'commit', '-q', '-am', 'base');
  await git(base, 'push', '-q', 'origin', 'main');
  const head = await revision(path);
  const started = await startMerge(path, 'main', 'origin');
  expect(started.files).toStrictEqual(['a.txt']);
  expect(started.unmarked).toStrictEqual([]);
  expect(await commitMerge(path, merge(head, ['a.txt']), 'chore: merge')).toBe(false);
  await abortMerge(path, head, '3');
  expect(await revision(path)).toBe(head);
  expect(await isDirty(path)).toBe(false);
  await expect(git(path, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD')).rejects.toThrow();
});

test('the worker lists a modify/delete or binary conflict, which holds no conflict marker, as unmarked', async () => {
  const { repo, other } = await clones();
  await writeFile(join(other, 'gone.txt'), 'start\n');
  await writeFile(join(other, 'img.bin'), Buffer.from([0, 1, 2]));
  await git(other, 'add', '-A');
  await git(other, 'commit', '-q', '-m', 'start');
  await git(other, 'push', '-q', 'origin', 'main');
  await git(repo.root, 'fetch', '-q', 'origin');
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  await git(path, 'config', 'user.name', 't');
  await git(path, 'config', 'user.email', 't@t');
  await writeFile(join(path, 'gone.txt'), 'branch\n');
  await writeFile(join(path, 'img.bin'), Buffer.from([0, 3, 4]));
  await git(path, 'commit', '-q', '-am', 'branch');
  await git(other, 'rm', '-q', 'gone.txt');
  await writeFile(join(other, 'img.bin'), Buffer.from([0, 5, 6]));
  await git(other, 'commit', '-q', '-am', 'base');
  await git(other, 'push', '-q', 'origin', 'main');
  const started = await startMerge(path, 'main', 'origin');
  expect(started.files).toStrictEqual(['gone.txt', 'img.bin']);
  expect(started.unmarked).toStrictEqual(['gone.txt', 'img.bin']);
});

test('the worker commits a conflict that the fixer resolved, and refuses a merge that the fixer aborted', async () => {
  const { path, base } = await diverged();
  await writeFile(join(base, 'a.txt'), 'base\n');
  await git(base, 'commit', '-q', '-am', 'base');
  await git(base, 'push', '-q', 'origin', 'main');
  const head = await revision(path);
  await startMerge(path, 'main', 'origin');
  await git(path, 'merge', '--abort');
  expect(await commitMerge(path, merge(head, ['a.txt']), 'chore: merge')).toBe(false);
  await startMerge(path, 'main', 'origin');
  await writeFile(join(path, 'a.txt'), 'branch and base\n=======\n');
  expect(await commitMerge(path, merge(head, ['a.txt']), 'chore: merge')).toBe(true);
  expect(await git(path, 'rev-parse', 'HEAD^1')).toBe(head);
  expect(await readFile(join(path, 'a.txt'), 'utf8')).toBe('branch and base\n=======\n');
});

async function fixerCommits(path: string, text: string): Promise<void> {
  await writeFile(join(path, 'a.txt'), text);
  await git(path, 'commit', '-q', '-am', 'fixer merge');
}

async function baseMoves(path: string, base: string): Promise<void> {
  await commit(base, 'c.txt');
  await git(base, 'push', '-q', 'origin', 'main');
  await git(path, 'fetch', '-q', 'origin');
}

test('the worker keeps a merge that the fixer committed after the remote base moved on', async () => {
  const { path, base } = await diverged();
  await writeFile(join(base, 'a.txt'), 'base\n');
  await git(base, 'commit', '-q', '-am', 'base');
  await git(base, 'push', '-q', 'origin', 'main');
  const head = await revision(path);
  const { target } = await startMerge(path, 'main', 'origin');
  await fixerCommits(path, 'branch and base\n');
  const merged = await revision(path);
  await baseMoves(path, base);
  expect(await git(path, 'rev-parse', 'origin/main')).not.toBe(target);
  expect(await commitMerge(path, merge(head, ['a.txt'], target), 'chore: merge')).toBe(false);
  expect(await revision(path)).toBe(merged);
});

test('the worker undoes a commit that the fixer made without the merged base or with a conflict marker', async () => {
  const { path, base } = await diverged();
  await writeFile(join(base, 'a.txt'), 'base\n');
  await git(base, 'commit', '-q', '-am', 'base');
  await git(base, 'push', '-q', 'origin', 'main');
  const head = await revision(path);
  const { target } = await startMerge(path, 'main', 'origin');
  await git(path, 'merge', '--abort');
  await fixerCommits(path, 'branch and base\n');
  expect(await commitMerge(path, merge(head, ['a.txt'], target), 'chore: merge')).toBe(false);
  expect(await revision(path)).toBe(head);
  await startMerge(path, 'main', 'origin');
  await fixerCommits(path, '<<<<<<< HEAD\nbranch\n=======\nbase\n>>>>>>> main\n');
  expect(await commitMerge(path, merge(head, ['a.txt'], target), 'chore: merge')).toBe(false);
  expect(await revision(path)).toBe(head);
  expect(await isDirty(path)).toBe(false);
});

test('the worker reports a branch that already holds the base with no merge to commit', async () => {
  const { path, base } = await diverged();
  await commit(base, 'b.txt');
  await git(base, 'push', '-q', 'origin', 'main');
  await startMerge(path, 'main', 'origin');
  expect(await commitMerge(path, merge(await revision(path), []), 'chore: merge')).toBe(true);
  const head = await revision(path);
  expect((await startMerge(path, 'main', 'origin')).files).toBe(undefined);
  expect(await revision(path)).toBe(head);
});

test('the worker lists a text conflict in a file with a conflict-marker-size attribute as marked and refuses to commit its markers', async () => {
  const { path, base } = await diverged();
  await writeFile(join(path, '.gitattributes'), '*.txt conflict-marker-size=10\n');
  await git(path, 'add', '.gitattributes');
  await git(path, 'commit', '-q', '-m', 'attributes');
  await writeFile(join(base, '.gitattributes'), '*.txt conflict-marker-size=10\n');
  await writeFile(join(base, 'a.txt'), 'base\n');
  await git(base, 'add', '-A');
  await git(base, 'commit', '-q', '-m', 'base');
  await git(base, 'push', '-q', 'origin', 'main');
  const head = await revision(path);
  const started = await startMerge(path, 'main', 'origin');
  expect(started.files).toStrictEqual(['a.txt']);
  expect(started.unmarked).toStrictEqual([]);
  expect(await readFile(join(path, 'a.txt'), 'utf8')).toMatch(/^<{10} /m);
  expect(await commitMerge(path, merge(head, ['a.txt']), 'chore: merge')).toBe(false);
});

for (const autoupdate of ['false', 'true']) {
  test(`the worker ignores a recorded rerere resolution (autoupdate ${autoupdate}) and leaves the conflict markers for the fixer`, async () => {
    const { path, base } = await diverged();
    await git(path, 'config', 'rerere.enabled', 'true');
    await git(path, 'config', 'rerere.autoupdate', autoupdate);
    await writeFile(join(base, 'a.txt'), 'base\n');
    await git(base, 'commit', '-q', '-am', 'base');
    await git(base, 'push', '-q', 'origin', 'main');
    const head = await revision(path);
    await git(path, 'fetch', '-q', 'origin');
    await git(path, 'merge', '-q', 'origin/main').catch(() => undefined);
    await writeFile(join(path, 'a.txt'), 'resolved\n');
    await git(path, 'add', 'a.txt');
    await git(path, 'commit', '-q', '--no-edit');
    await git(path, 'reset', '-q', '--hard', head);
    const started = await startMerge(path, 'main', 'origin');
    expect(started.files).toStrictEqual(['a.txt']);
    expect(started.unmarked).toStrictEqual([]);
    expect(await readFile(join(path, 'a.txt'), 'utf8')).toMatch(/^<{7} /m);
  });
}

test('the worker lists a text conflict as marked when the merged base adds a conflict-marker-size attribute and refuses to commit its markers', async () => {
  const { path, base } = await diverged();
  await writeFile(join(base, '.gitattributes'), '*.txt conflict-marker-size=10\n');
  await writeFile(join(base, 'a.txt'), 'base\n');
  await git(base, 'add', '-A');
  await git(base, 'commit', '-q', '-m', 'base');
  await git(base, 'push', '-q', 'origin', 'main');
  const head = await revision(path);
  const started = await startMerge(path, 'main', 'origin');
  expect(started.files).toStrictEqual(['a.txt']);
  expect(started.unmarked).toStrictEqual([]);
  expect(await readFile(join(path, 'a.txt'), 'utf8')).toMatch(/^<{7} /m);
  expect(await commitMerge(path, merge(head, ['a.txt']), 'chore: merge')).toBe(false);
});

test('the worker fast-forwards a branch with no commits of its own to a moved base for a user with merge.ff set to only, adding no merge commit', async () => {
  const { repo, other } = await clones();
  const { path } = await addWorktree(repo, 3, '3', 'main', 'origin', false);
  await git(path, 'config', 'merge.ff', 'only');
  const moved = await commit(other, 'b.txt');
  await git(other, 'push', '-q', 'origin', 'main');
  expect((await startMerge(path, 'main', 'origin')).files).toBe(undefined);
  expect(await revision(path)).toBe(moved);
});
