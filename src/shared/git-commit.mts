import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { message } from './errors.mts';
import {
  excludePath,
  git,
  hasCaseRenames,
  indexedSubmodules,
  revision,
  stageAll,
  succeeds,
  untrackedNestedRepositoryExclusions,
} from './git.mts';
import { outputBlock } from './text.mts';

export class HookError extends Error {
  readonly hook: string | undefined;

  constructor(failure: string, hook?: string) {
    super(failure);
    this.hook = hook;
  }
}

export class FormatError extends HookError {
  readonly failure: string;
  readonly output: string;

  constructor(failure: string, output: string) {
    super(`${failure}${outputBlock(output)}`);
    this.failure = failure;
    this.output = output;
  }
}

export type Format = () => Promise<void>;

type CommitOptions = {
  hooks?: boolean;
  format?: Format;
  staging?: 'all' | 'parentFiles';
};

export async function commitAll(
  cwd: string,
  commitMessage: string,
  options: CommitOptions = {},
): Promise<boolean> {
  const status = await git(cwd, [
    'status',
    '--porcelain',
    '--untracked-files=normal',
    '--ignore-submodules=dirty',
  ]);
  if (status.length === 0 && !(await hasCaseRenames(cwd))) {
    return false;
  }
  return commitEverything(cwd, commitMessage, options);
}

export async function saveSetupOutput(cwd: string, candidate: string): Promise<void> {
  if ((await revision(cwd)) !== candidate) {
    await git(cwd, ['update-ref', '--no-deref', 'HEAD', candidate]);
  }
  await git(cwd, ['reset', '--mixed', candidate]);
  await git(cwd, ['checkout-index', '--all', '--force', '--index']);
  await git(cwd, ['submodule', 'update', '--checkout', '--recursive']);
  await commitEverything(cwd, 'chore: setup output', { hooks: false, staging: 'parentFiles' });
}

export async function commitEverything(
  cwd: string,
  commitMessage: string,
  { hooks = true, format, staging = 'all' }: CommitOptions = {},
): Promise<boolean> {
  await format?.();
  const excluded = await untrackedNestedRepositoryExclusions(cwd);
  const staged = staging === 'all' ? await stagedSubmodules(cwd) : [];
  const kept = staging === 'all' ? staged : await indexedSubmodules(cwd);
  excluded.push(...kept.map(excludePath));
  await stageAll(cwd, excluded);
  if (staging === 'all') {
    await stageSubmoduleUpdates(cwd);
  }
  if (
    (format !== undefined || staging === 'parentFiles' || excluded.length > 0) &&
    (await succeeds(cwd, ['diff', '--cached', '--quiet', '--ignore-submodules=none', 'HEAD']))
  ) {
    return false;
  }
  const unmoved = await unmovedCheckouts(cwd, staged);
  await commitStaged(cwd, commitMessage, { hooks });
  await checkOutSubmodules(cwd, unmoved);
  return true;
}

export async function stageParentFiles(cwd: string): Promise<void> {
  const excluded = [
    ...(await untrackedNestedRepositoryExclusions(cwd)),
    ...(await indexedSubmodules(cwd)).map(excludePath),
  ];
  await stageAll(cwd, excluded);
}

async function stagedPaths(cwd: string): Promise<Set<string>> {
  const output = await git(cwd, [
    'diff',
    '--cached',
    '--name-only',
    '-z',
    '--no-renames',
    '--ignore-submodules=none',
  ]);
  return new Set(output.split('\0'));
}

async function stagedSubmodules(cwd: string): Promise<string[]> {
  const staged = await stagedPaths(cwd);
  return (await indexedSubmodules(cwd)).filter((path) => staged.has(path));
}

async function changedSubmodules(cwd: string): Promise<string[]> {
  const changes = await git(cwd, [
    'diff',
    '--raw',
    '-z',
    '--no-renames',
    '--ignore-submodules=dirty',
  ]);
  const fields = changes.split('\0');
  const paths: string[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const path = fields[index + 1];
    if (path && fields[index]?.startsWith(':160000 160000 ')) {
      paths.push(path);
    }
  }
  return paths;
}

async function unmovedCheckouts(cwd: string, staged: string[]): Promise<string[]> {
  const unmoved: string[] = [];
  for (const path of staged) {
    const previous = await git(cwd, ['rev-parse', `HEAD:${path}`]).catch(() => undefined);
    const checkout = await revision(join(cwd, path)).catch(() => undefined);
    if (previous !== undefined && checkout === previous) {
      unmoved.push(path);
    }
  }
  return unmoved;
}

async function checkOutSubmodules(cwd: string, unmoved: string[]): Promise<void> {
  if (unmoved.length === 0) {
    return;
  }
  const changed = await changedSubmodules(cwd);
  for (const path of unmoved.filter((path) => changed.includes(path))) {
    try {
      await git(cwd, [
        'submodule',
        'update',
        '--checkout',
        '--recursive',
        '--',
        `:(literal,top)${path}`,
      ]);
    } catch {
      const committed = await git(cwd, ['rev-parse', `HEAD:${path}`]);
      await git(join(cwd, path), ['update-ref', '--no-deref', 'HEAD', committed]).catch(
        () => undefined,
      );
    }
  }
}

async function stageSubmoduleUpdates(cwd: string): Promise<void> {
  const paths = await changedSubmodules(cwd);
  if (paths.length === 0) {
    return;
  }
  const staged = await stagedPaths(cwd);
  const unstagedPaths = paths.filter((path) => !staged.has(path));
  if (unstagedPaths.length > 0) {
    await git(cwd, [
      'add',
      '--force',
      '--',
      ...unstagedPaths.map((path) => `:(literal,top)${path}`),
    ]);
  }
}

export async function commitStaged(
  cwd: string,
  commitMessage: string,
  { hooks = true }: Pick<CommitOptions, 'hooks'> = {},
): Promise<void> {
  const folder = await mkdtemp(join(tmpdir(), 'next-issue-message-'));
  const emptyHooks = join(folder, 'hooks');
  await mkdir(emptyHooks);
  const commit = (args: string[]) =>
    git(cwd, ['-c', `core.hooksPath=${emptyHooks}`, 'commit', '--no-verify', ...args]);
  try {
    if (!hooks) {
      await commit(['-m', commitMessage]);
      return;
    }
    const file = resolve(cwd, await git(cwd, ['rev-parse', '--git-path', 'COMMIT_EDITMSG']));
    await writeFile(file, `${commitMessage}\n`);
    await runHook(cwd, 'pre-commit');
    await runHook(cwd, 'prepare-commit-msg', file, 'message');
    await runHook(cwd, 'commit-msg', file);
    await commit(['-m', commitMessage]);
    await git(cwd, ['hook', 'run', '--ignore-missing', 'post-commit']).catch(() => undefined);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

async function runHook(cwd: string, name: string, ...args: string[]): Promise<void> {
  try {
    await git(cwd, ['hook', 'run', '--ignore-missing', name, '--', ...args]);
  } catch (error) {
    throw new HookError(message(error), name);
  }
}
