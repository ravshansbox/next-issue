import { realpathSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const WORKTREE_DIR = '.worktrees';

const HARNESS_WORKTREE = new RegExp(
  `^(.*)${sep}${WORKTREE_DIR.replace('.', '\\.')}${sep}next-issue-(?:\\d+|hunt(?:-\\d+)?)(?=${sep}|$)`,
);

const TOOL_FOLDER = `${sep}${join('node_modules', '.bin')}`;

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function folderInMain(path: string, main: string): string | undefined {
  const folder = relative(main, path);
  return folder === '..' || folder.startsWith(`..${sep}`) ? undefined : folder;
}

function inWorktree(entry: string, main: string, worktree: string): string {
  if (!isAbsolute(entry) || !entry.endsWith(TOOL_FOLDER)) {
    return entry;
  }
  const folder = folderInMain(realPath(entry.slice(0, -TOOL_FOLDER.length)), main);
  return folder === undefined ? entry : join(worktree, folder, TOOL_FOLDER);
}

function environmentInMain(environment: string | undefined, main: string) {
  if (environment === undefined || !isAbsolute(environment)) {
    return undefined;
  }
  const folder = folderInMain(join(realPath(dirname(environment)), basename(environment)), main);
  return folder === undefined ? undefined : { bin: join(environment, 'bin'), folder };
}

export function worktreeEnv(env: NodeJS.ProcessEnv, cwd: string | undefined): NodeJS.ProcessEnv {
  const found = cwd === undefined ? null : HARNESS_WORKTREE.exec(cwd);
  if (found === null) {
    return env;
  }
  const { INIT_CWD: _initCwd, npm_config_user_agent: _npmUserAgent, ...kept } = env;
  const [worktree, main = ''] = found;
  const mainPath = realPath(main);
  const environment = environmentInMain(env.VIRTUAL_ENV, mainPath);
  if (environment !== undefined) {
    delete kept.VIRTUAL_ENV;
  }
  if (env.PATH === undefined) {
    return kept;
  }
  const entries = env.PATH.split(delimiter).map((entry) =>
    environment !== undefined && isAbsolute(entry) && resolve(entry) === environment.bin
      ? join(worktree, environment.folder, 'bin')
      : inWorktree(entry, mainPath, worktree),
  );
  return { ...kept, PATH: entries.join(delimiter) };
}
