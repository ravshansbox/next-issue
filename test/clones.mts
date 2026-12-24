import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { must } from '../src/shared/exec.mts';
import type { Repo } from '../src/shared/git.mts';
import { tempDir } from './temp-dir.mts';

export function git(cwd: string, ...args: string[]): Promise<string> {
  return must('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd });
}

export async function commit(cwd: string, name: string): Promise<string> {
  await writeFile(join(cwd, name), `${name}\n`);
  await git(cwd, 'add', name);
  await git(cwd, 'commit', '-q', '-m', name);
  return git(cwd, 'rev-parse', 'HEAD');
}

export async function commitNestedRepository(cwd: string): Promise<void> {
  const nested = join(cwd, 'nested');
  await mkdir(nested);
  await git(nested, 'init', '-q');
  await git(nested, 'commit', '-q', '--allow-empty', '-m', 'nested');
  await git(cwd, 'add', 'nested');
  await git(cwd, 'commit', '-qm', 'add nested repository');
}

export async function clones(): Promise<{ repo: Repo; other: string }> {
  const base = await tempDir();
  const remote = join(base, 'remote.git');
  await git(base, 'init', '-q', '--bare', '-b', 'main', remote);
  const other = join(base, 'other');
  await git(base, 'clone', '-q', remote, other);
  await git(other, 'checkout', '-q', '-B', 'main');
  await commit(other, 'a.txt');
  await git(other, 'push', '-q', 'origin', 'main');
  const root = join(base, 'tool');
  await git(base, 'clone', '-q', remote, root);
  return { repo: { owner: 'acme', name: 'tool', root }, other };
}
