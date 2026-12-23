import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { message } from './errors.mts';
import { git, revision, succeeds } from './git.mts';
import { outputBlock } from './text.mts';

export class HookError extends Error {}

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
  if (status.length === 0) {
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
  if (staging === 'parentFiles') {
    excluded.push(...(await indexedSubmoduleExclusions(cwd)));
  }
  await git(cwd, ['add', '-A', '--', ...excluded]);
  if (staging === 'all') {
    await stageSubmoduleUpdates(cwd);
  }
  if (
    (format !== undefined || staging === 'parentFiles' || excluded.length > 0) &&
    (await succeeds(cwd, ['diff', '--cached', '--quiet', '--ignore-submodules=none', 'HEAD']))
  ) {
    return false;
  }
  await commitStaged(cwd, commitMessage, { hooks });
  return true;
}

export async function stageTrackedFiles(cwd: string): Promise<void> {
  await git(cwd, ['add', '-u', '--', ...(await indexedSubmoduleExclusions(cwd))]);
}

async function untrackedNestedRepositoryExclusions(cwd: string): Promise<string[]> {
  const untracked = await git(cwd, ['ls-files', '--others', '--exclude-standard', '-z']);
  return untracked
    .split('\0')
    .filter((path) => path.endsWith('/'))
    .map((path) => excludePath(path.slice(0, -1)));
}

function excludePath(path: string): string {
  return `:(exclude,literal,top)${path}`;
}

async function stageSubmoduleUpdates(cwd: string): Promise<void> {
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
  if (paths.length === 0) {
    return;
  }
  const staged = await git(cwd, [
    'diff',
    '--cached',
    '--name-only',
    '-z',
    '--no-renames',
    '--ignore-submodules=none',
  ]);
  const stagedPaths = new Set(staged.split('\0'));
  const unstagedPaths = paths.filter((path) => !stagedPaths.has(path));
  if (unstagedPaths.length > 0) {
    await git(cwd, [
      'add',
      '--force',
      '--',
      ...unstagedPaths.map((path) => `:(literal,top)${path}`),
    ]);
  }
}

async function indexedSubmoduleExclusions(cwd: string): Promise<string[]> {
  const entries = await git(cwd, ['ls-files', '--stage', '-z']);
  return entries.split('\0').flatMap((entry) => {
    const separator = entry.indexOf('\t');
    if (separator === -1 || !/^160000 [0-9a-f]+ 0$/.test(entry.slice(0, separator))) {
      return [];
    }
    return [excludePath(entry.slice(separator + 1))];
  });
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
    const file = join(folder, 'COMMIT_EDITMSG');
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
    throw new HookError(message(error));
  }
}
