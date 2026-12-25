import { realpathSync } from 'node:fs';
import { delimiter, isAbsolute, join, relative, sep } from 'node:path';

export const WORKTREE_DIR = '.worktrees';

const HARNESS_WORKTREE = new RegExp(
  `^(.*)${sep}${WORKTREE_DIR.replace('.', '\\.')}${sep}next-issue-(?:\\d+|hunt)(?=${sep}|$)`,
);

const TOOL_FOLDER = `${sep}${join('node_modules', '.bin')}`;

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function inWorktree(entry: string, main: string, worktree: string): string {
  if (!isAbsolute(entry) || !entry.endsWith(TOOL_FOLDER)) {
    return entry;
  }
  const folder = relative(main, realPath(entry.slice(0, -TOOL_FOLDER.length)));
  if (folder === '..' || folder.startsWith(`..${sep}`)) {
    return entry;
  }
  return join(worktree, folder, TOOL_FOLDER);
}

export function worktreeEnv(env: NodeJS.ProcessEnv, cwd: string | undefined): NodeJS.ProcessEnv {
  const found = cwd === undefined ? null : HARNESS_WORKTREE.exec(cwd);
  if (found === null) {
    return env;
  }
  const { INIT_CWD: _initCwd, npm_config_user_agent: _npmUserAgent, ...kept } = env;
  if (env.PATH === undefined) {
    return kept;
  }
  const [worktree, main = ''] = found;
  const mainPath = realPath(main);
  const entries = env.PATH.split(delimiter).map((entry) => inWorktree(entry, mainPath, worktree));
  return { ...kept, PATH: entries.join(delimiter) };
}
