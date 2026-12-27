import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { failedWith, run, succeeded } from '../shared/exec.mts';
import { readTextOrEmpty } from '../shared/files.mts';
import { commitStaged, stageParentFiles } from '../shared/git-commit.mts';
import {
  currentBranch,
  fetchBase,
  git,
  gitWithoutHooks,
  isAncestor,
  keepingIndexCase,
  matchIndexCase,
  resetHard,
  stageEverything,
  succeeds,
} from '../shared/git.mts';

type MergeStart = { target: string; files: string[] | undefined; unmarked: string[] };

export async function startMerge(cwd: string, base: string, remote: string): Promise<MergeStart> {
  const target = await git(cwd, ['rev-parse', await fetchBase(cwd, base, remote)]);
  const collisions = await ignoredCollisions(cwd, target);
  if (collisions.length > 0) {
    throw new Error(
      `git merge ${target} failed: ignored files would be overwritten by merge:\n${collisions.join('\n')}`,
    );
  }
  const result = await keepingIndexCase(cwd, () =>
    run('git', [...NO_RERERE, 'merge', '--ff', '--no-commit', target], { cwd }),
  );
  if (succeeded(result)) {
    return { target, files: (await merging(cwd)) ? [] : undefined, unmarked: [] };
  }
  const files = await unmergedFiles(cwd);
  if (files.length === 0) {
    throw new Error(`git merge ${target} failed: ${result.stderr.trim()}`);
  }
  const unmarked: string[] = [];
  for (const file of files) {
    if (!(await hasConflictMarkers(cwd, [file], 'HEAD'))) {
      unmarked.push(file);
    }
  }
  return { target, files, unmarked };
}

const NO_RERERE = ['-c', 'rerere.enabled=false', '-c', 'rerere.autoUpdate=false'];

async function ignoredCollisions(cwd: string, target: string): Promise<string[]> {
  const changes = await run(
    'git',
    ['diff', '--name-only', '-z', '--no-renames', '--diff-filter=d', `HEAD...${target}`, '--'],
    { cwd },
  );
  if (!succeeded(changes)) {
    throw new Error(failedWith('git diff', changes));
  }
  const incoming = new Set(changes.stdout.split('\0').filter((file) => file !== ''));
  if (incoming.size === 0) {
    return [];
  }
  const incomingAncestors = new Set<string>();
  for (const file of incoming) {
    let index = file.lastIndexOf('/');
    while (index > 0) {
      incomingAncestors.add(file.slice(0, index));
      index = file.lastIndexOf('/', index - 1);
    }
  }
  const ignored = await run(
    'git',
    ['ls-files', '--others', '--ignored', '--exclude-standard', '-z'],
    { cwd },
  );
  if (!succeeded(ignored)) {
    throw new Error(failedWith('git ls-files', ignored));
  }
  return ignored.stdout
    .split('\0')
    .filter((file) => file !== '' && collides(file, incoming, incomingAncestors))
    .sort((left, right) => left.localeCompare(right));
}

function collides(file: string, incoming: Set<string>, incomingAncestors: Set<string>): boolean {
  if (incoming.has(file) || incomingAncestors.has(file)) {
    return true;
  }
  let index = file.lastIndexOf('/');
  while (index > 0) {
    if (incoming.has(file.slice(0, index))) {
      return true;
    }
    index = file.lastIndexOf('/', index - 1);
  }
  return false;
}

export async function unmergedFiles(cwd: string): Promise<string[]> {
  const args = ['diff', '--name-only', '-z', '--diff-filter=U'];
  const listed = await run('git', args, { cwd });
  if (!succeeded(listed)) {
    throw new Error(failedWith(`git ${args.join(' ')}`, listed));
  }
  return listed.stdout.split('\0').filter((file) => file !== '');
}

const MERGE_FILES = ['index', 'MERGE_HEAD', 'MERGE_MSG', 'MERGE_MODE'];

const REVERT_FILES = ['index'];

export async function holdMerge(cwd: string): Promise<(() => Promise<void>) | undefined> {
  const files = (await merging(cwd))
    ? MERGE_FILES
    : (await reverting(cwd))
      ? REVERT_FILES
      : undefined;
  if (files === undefined) {
    return undefined;
  }
  const folder = await git(cwd, ['rev-parse', '--absolute-git-dir']);
  const saved = await Promise.all(
    files.map(async (name) => {
      const path = join(folder, name);
      return { path, content: await readFile(path) };
    }),
  );
  const putBack = async (): Promise<void> => {
    for (const { path, content } of saved) {
      await writeFile(path, content);
    }
  };
  await stageEverything(cwd);
  const tree = await git(cwd, ['write-tree']);
  await putBack();
  return async () => {
    await stageEverything(cwd);
    await git(cwd, ['read-tree', '--reset', '-u', tree]);
    await matchIndexCase(cwd);
    await putBack();
  };
}

async function merging(cwd: string): Promise<boolean> {
  return succeeds(cwd, ['rev-parse', '--quiet', '--verify', 'MERGE_HEAD']);
}

async function reverting(cwd: string): Promise<boolean> {
  return succeeds(cwd, ['rev-parse', '--quiet', '--verify', 'REVERT_HEAD']);
}

const DEFAULT_MARKER_SIZE = 7;

function conflictMarker(size: number): RegExp {
  return new RegExp(`^(?:<{${size}}|>{${size}})(?: |$)`, 'm');
}

async function markerSizes(cwd: string, file: string, before: string): Promise<Set<number>> {
  return new Set([await markerSize(cwd, file, ['--source', before]), await markerSize(cwd, file)]);
}

async function markerSize(cwd: string, file: string, source: string[] = []): Promise<number> {
  const args = ['check-attr', '-z', ...source, 'conflict-marker-size', '--', file];
  const result = await run('git', args, { cwd });
  if (!succeeded(result)) {
    throw new Error(failedWith(`git ${args.join(' ')}`, result));
  }
  const value = Number(result.stdout.split('\0')[2]);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_MARKER_SIZE;
}

export type Merge = { before: string; target: string; files: string[]; branch: string };

export async function commitMerge(cwd: string, merge: Merge, message: string): Promise<boolean> {
  if ((await currentBranch(cwd)) !== merge.branch) {
    await keepingIndexCase(cwd, () => gitWithoutHooks(cwd, ['checkout', '--force', merge.branch]));
  }
  if (!(await merging(cwd))) {
    await refuseUnmerged(cwd, merge);
    return false;
  }
  if (await hasConflictMarkers(cwd, merge.files, merge.before)) {
    return false;
  }
  if (merge.files.length > 0) {
    await stageParentFiles(cwd);
  }
  await commitStaged(cwd, message, { hooks: false });
  return true;
}

async function refuseUnmerged(cwd: string, merge: Merge): Promise<void> {
  const holdsBase = await isAncestor(cwd, merge.target, 'HEAD');
  if (!holdsBase || (await hasConflictMarkers(cwd, merge.files, merge.before))) {
    await resetHard(cwd, merge.before);
  }
}

export async function hasConflictMarkers(
  cwd: string,
  files: string[],
  before: string,
): Promise<boolean> {
  for (const file of files) {
    const text = await readTextOrEmpty(join(cwd, file));
    for (const size of await markerSizes(cwd, file, before)) {
      if (conflictMarker(size).test(text)) {
        return true;
      }
    }
  }
  return false;
}

export async function abortMerge(cwd: string, target: string, branch: string): Promise<void> {
  if ((await currentBranch(cwd)) !== branch) {
    await gitWithoutHooks(cwd, ['checkout', '--force', branch]);
  }
  await resetHard(cwd, target);
}
