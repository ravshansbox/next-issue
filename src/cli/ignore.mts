import { randomUUID } from 'node:crypto';
import {
  appendFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { hasCode } from '../shared/errors.mts';
import { readTextIfPresent, unlessMissing } from '../shared/files.mts';
import { git } from '../shared/git.mts';
import { STATE_DIR } from '../shared/state.mts';
import { WORKTREE_DIR } from '../shared/worktree-env.mts';
import { PROJECT_SKILL_FOLDERS } from './skills.mts';

export const SETUP_EXCLUSIONS = [`${STATE_DIR}/`, `${WORKTREE_DIR}/`, ...PROJECT_SKILL_FOLDERS];

export async function excludeFile(root: string): Promise<string> {
  return join(resolve(root, await git(root, ['rev-parse', '--git-common-dir'])), 'info', 'exclude');
}

export async function ensureExcluded(path: string, entry: string): Promise<boolean> {
  const current = (await readTextIfPresent(path)) ?? '';
  if (current.split('\n').some((line) => line.trim() === entry)) {
    return false;
  }
  const gap = current.length === 0 || current.endsWith('\n') ? '' : '\n';
  await mkdir(join(path, '..'), { recursive: true });
  await appendFile(path, `${gap}${excludeMarker(entry)}\n${entry}\n`);
  return true;
}

function excludeMarker(entry: string): string {
  return `# next-issue: ${entry}`;
}

async function retainedFiles(worktree: string, entry: string): Promise<boolean> {
  const children = await readdir(join(worktree, entry)).catch((error: unknown) => {
    if (hasCode(error, 'ENOENT') || hasCode(error, 'ENOTDIR')) {
      return [];
    }
    throw error;
  });
  return (
    children.length > 0 ||
    (await git(worktree, ['ls-files', '--others', '--ignored', `--exclude=${entry}`, '-z'])) !== ''
  );
}

export async function removeExclusions(root: string): Promise<string[]> {
  const path = await excludeFile(root);
  const info = await unlessMissing(() => lstat(path));
  if (info === undefined) {
    return [];
  }
  if (!info.isFile()) {
    return ['kept info/exclude: not a regular file'];
  }
  const current = await readFile(path, 'latin1');
  const worktrees = (await git(root, ['worktree', 'list', '--porcelain', '-z']))
    .split('\0')
    .filter((field) => field.startsWith('worktree '))
    .map((field) => field.slice('worktree '.length));
  const lines = current.split('\n');
  const notes: string[] = [];
  const removed = new Set<number>();
  for (const entry of SETUP_EXCLUSIONS) {
    const matches = lines.flatMap((line, index) => (line.trim() === entry ? [index] : []));
    const owned = matches.filter(
      (index) => lines[index] === entry && lines[index - 1] === excludeMarker(entry),
    );
    if (matches.length > owned.length || owned.length > 1) {
      notes.push(`kept ${entry} in info/exclude: ambiguous ownership`);
      continue;
    }
    const [index] = owned;
    if (index === undefined) {
      continue;
    }
    let needed = false;
    for (const worktree of worktrees) {
      if ((await unlessMissing(() => stat(worktree))) && (await retainedFiles(worktree, entry))) {
        needed = true;
        break;
      }
    }
    if (needed) {
      notes.push(`kept ${entry} in info/exclude: retained files`);
    } else {
      removed.add(index - 1);
      removed.add(index);
      notes.push(`removed ${entry} from info/exclude`);
    }
  }
  if (removed.size > 0) {
    const draft = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(draft, lines.filter((_, index) => !removed.has(index)).join('\n'), {
        encoding: 'latin1',
        flag: 'wx',
        mode: info.mode,
      });
      await rename(draft, path);
    } finally {
      await rm(draft, { force: true });
    }
  }
  return notes;
}

export async function removeIgnored(root: string, entries: string[]): Promise<string[]> {
  const path = join(root, '.gitignore');
  const current = await readTextIfPresent(path);
  if (current === undefined) {
    return [];
  }
  const lines = current.split('\n');
  const removed = entries.filter((entry) => lines.some((line) => line.trim() === entry));
  if (removed.length === 0) {
    return [];
  }
  const kept = lines.filter((line) => !removed.includes(line.trim())).join('\n');
  await (kept.trim() === '' ? rm(path) : writeFile(path, kept));
  return removed;
}
