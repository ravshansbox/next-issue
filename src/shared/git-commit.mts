import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { message } from './errors.mts';
import { git, isDirty, revision, succeeds } from './git.mts';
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
  if (!(await isDirty(cwd))) {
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
  const excluded = await indexedSubmoduleExclusions(cwd);
  await git(cwd, ['add', '-A', '--', ...excluded]);
  if (
    !(await succeeds(cwd, ['diff', '--cached', '--quiet', '--ignore-submodules=none', candidate]))
  ) {
    await commitStaged(cwd, 'chore: setup output', { hooks: false });
  }
}

export async function commitEverything(
  cwd: string,
  commitMessage: string,
  { hooks = true, format, staging = 'all' }: CommitOptions = {},
): Promise<boolean> {
  await format?.();
  const excluded = staging === 'parentFiles' ? await nestedRepositoryExclusions(cwd) : [];
  await git(cwd, ['add', '-A', '--', ...excluded]);
  if (
    (format !== undefined || staging === 'parentFiles') &&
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

async function nestedRepositoryExclusions(cwd: string): Promise<string[]> {
  const indexed = await indexedSubmoduleExclusions(cwd);
  const untracked = await git(cwd, ['ls-files', '--others', '--exclude-standard', '-z']);
  return indexed.concat(
    untracked
      .split('\0')
      .filter((path) => path.endsWith('/'))
      .map((path) => excludePath(path.slice(0, -1))),
  );
}

function excludePath(path: string): string {
  return `:(exclude,literal,top)${path}`;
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
    await commit(['-F', file]);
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
