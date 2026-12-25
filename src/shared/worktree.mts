import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { message } from './errors.mts';
import { commitAll } from './git-commit.mts';
import {
  currentBranch,
  hasCaseRenames,
  keepingIndexCase,
  fetchBase,
  git,
  gitFetch,
  gitWithoutHooks,
  isAncestor,
  oneFetchAtATime,
  remoteBranchHead,
  remoteRef,
  type Repo,
  resetHard,
  revision,
  SHOW_UNTRACKED,
  succeeds,
} from './git.mts';
import { WORKTREE_DIR } from './worktree-env.mts';
import type { BranchRewrite } from './state.mts';

type Worktree = {
  path: string;
  baseUpdated: boolean;
  remoteHead: string;
  baseHead: string;
};

export class BranchFastForwardError extends Error {
  constructor(cause: unknown) {
    super(message(cause), { cause });
  }
}

export function huntPath(repo: Repo): string {
  return join(repo.root, WORKTREE_DIR, 'next-issue-hunt');
}

export function worktreePath(repo: Repo, issue: number): string {
  return join(repo.root, WORKTREE_DIR, `next-issue-${issue}`);
}

export async function addWorktree(
  repo: Repo,
  issue: number,
  branch: string,
  base: string,
  remote: string,
  start: boolean,
  rewrite?: BranchRewrite,
  arrived?: () => Promise<void>,
): Promise<Worktree> {
  const remoteBase = remoteRef(remote, base);
  const baseUpdated = await fastForwardBase(repo, base, remote, arrived);
  const baseHead = await git(repo.root, ['rev-parse', remoteBase]);
  await git(repo.root, ['worktree', 'prune']);
  await releaseFromHunt(repo, branch);
  await refuseOwnWorktree(repo, issue, branch);
  const remoteHead = await fetchIssueHead(repo, remote, branch);
  const pushed = remoteHead !== '';
  const existing = await findWorktree(repo, issue, branch);
  const path = existing ?? worktreePath(repo, issue);
  const target = pushed ? remoteHead : remoteBase;
  if (start) {
    if (existing !== undefined) {
      await commitAll(existing, 'chore: edits left in the worktree', { hooks: false });
    }
    await keepUnmergedCommits(repo, branch, target);
  }
  if (existing === undefined) {
    const reuseBranch = !start && (await hasWork(repo, branch, pushed, remoteBase));
    if (existsSync(join(path, '.git'))) {
      await keepDetachedEdits(repo, path, branch);
      await checkoutIssueBranch(path, reuseBranch ? [branch] : ['-B', branch, target]);
    } else {
      await gitWithoutHooks(
        repo.root,
        reuseBranch
          ? ['worktree', 'add', path, branch]
          : ['worktree', 'add', '-B', branch, path, target],
      );
    }
  } else if (start) {
    await checkoutIssueBranch(path, ['-B', branch, target]);
  }
  if (pushed) {
    await bringToRemoteHead(path, remoteHead, rewrite);
  }
  return { path, baseUpdated, remoteHead, baseHead };
}

async function bringToRemoteHead(
  path: string,
  remoteHead: string,
  rewrite?: BranchRewrite,
): Promise<void> {
  if (
    rewrite !== undefined &&
    rewrite.from === remoteHead &&
    (await revision(path)) === rewrite.to
  ) {
    return;
  }
  if (await isAncestor(path, remoteHead, 'HEAD')) {
    if (await succeeds(path, ['rev-parse', '--quiet', '--verify', 'MERGE_HEAD'])) {
      await resetHard(path, 'HEAD');
    }
    return;
  }
  try {
    await keepingIndexCase(path, () =>
      git(path, ['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', remoteHead]),
    );
  } catch (error) {
    throw new BranchFastForwardError(error);
  }
}

async function checkoutIssueBranch(path: string, args: string[]): Promise<void> {
  await keepingIndexCase(path, () =>
    gitWithoutHooks(path, ['checkout', '--no-overwrite-ignore', ...args]),
  );
}

async function keepDetachedEdits(repo: Repo, path: string, branch: string): Promise<void> {
  await refuseUnregistered(repo, path);
  if ((await currentBranch(path)) !== undefined) {
    await git(path, ['update-ref', '--no-deref', 'HEAD', 'HEAD']);
  }
  await commitAll(path, 'chore: edits left on a detached HEAD', { hooks: false });
  if ((await git(path, ['for-each-ref', '--count=1', '--contains', 'HEAD'])) !== '') {
    return;
  }
  await git(path, ['branch', `${branch}-detached-${(await revision(path)).slice(0, 7)}`]);
}

async function refuseUnregistered(repo: Repo, path: string): Promise<void> {
  for (const lines of await worktreeBlocks(repo)) {
    if (await samePath(worktreeLine(lines) ?? '', path)) {
      return;
    }
  }
  throw new Error(
    `${path} holds a Git repository that is not a linked worktree of this repository, so the issue cannot have its own worktree; move or remove it and try again`,
  );
}

async function keepUnmergedCommits(repo: Repo, branch: string, target: string): Promise<void> {
  const local = `refs/heads/${branch}`;
  if (!(await hasBranch(repo, branch)) || (await isAncestor(repo.root, local, target))) {
    return;
  }
  const head = await git(repo.root, ['rev-parse', local]);
  await git(repo.root, ['branch', '--force', `${branch}-kept-${head.slice(0, 7)}`, local]);
}

async function hasWork(
  repo: Repo,
  branch: string,
  pushed: boolean,
  base: string,
): Promise<boolean> {
  if (!(await hasBranch(repo, branch))) {
    return false;
  }
  return pushed || !(await isAncestor(repo.root, `refs/heads/${branch}`, base));
}

async function hasBranch(repo: Repo, name: string): Promise<boolean> {
  const list = await git(repo.root, ['branch', '--list', name]);
  return list.length > 0;
}

async function fetchIssueHead(repo: Repo, remote: string, branch: string): Promise<string> {
  if ((await remoteBranchHead(repo, remote, branch)) === '') {
    return '';
  }
  const source = `refs/heads/${branch}`;
  const upstream = remoteRef(remote, branch);
  return oneFetchAtATime(async () => {
    await git(repo.root, ['fetch', remote, `+${source}:${upstream}`]);
    return git(repo.root, ['rev-parse', upstream]);
  });
}

export async function fastForwardBase(
  repo: Repo,
  base: string,
  remote: string,
  arrived?: () => Promise<void>,
): Promise<boolean> {
  await fetchBase(repo.root, base, remote);
  const { updated, broughtCommits } = await updateBase(repo, base, remote);
  if (broughtCommits) {
    await arrived?.();
  }
  return updated;
}

async function updateBase(
  repo: Repo,
  base: string,
  remote: string,
): Promise<{ updated: boolean; broughtCommits: boolean }> {
  const remoteBase = remoteRef(remote, base);
  const checkedOut = (await currentBranch(repo.root)) === base;
  const args = checkedOut
    ? ['merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', remoteBase]
    : ['fetch', '.', `${remoteBase}:${base}`];
  return oneFetchAtATime(async () => {
    const before = checkedOut ? await revision(repo.root) : undefined;
    const updated = await succeeds(repo.root, args);
    const broughtCommits = before !== undefined && (await revision(repo.root)) !== before;
    return { updated, broughtCommits };
  });
}

export async function linkedWorktree(repo: Repo, issue: number): Promise<string | undefined> {
  const path = worktreePath(repo, issue);
  for (const [index, lines] of (await worktreeBlocks(repo)).entries()) {
    if (index === 0) {
      continue;
    }
    const line = worktreeLine(lines);
    if (line !== undefined && (await samePath(line, path))) {
      return path;
    }
  }
  return undefined;
}

export async function restoreSquashWorktree(
  repo: Repo,
  issue: number,
  branch: string,
  sha: string,
): Promise<void> {
  const path = await linkedWorktree(repo, issue);
  if (path === undefined) {
    return;
  }
  const ref = `refs/heads/${branch}`;
  if (!(await succeeds(repo.root, ['rev-parse', '--verify', '--quiet', ref]))) {
    return;
  }
  if ((await git(repo.root, ['rev-parse', ref])) !== sha) {
    return;
  }
  const current = await currentBranch(path);
  if (current !== undefined && current !== branch) {
    await keepDetachedEdits(repo, path, branch);
  }
  await resetHard(path, sha);
  await gitWithoutHooks(path, ['checkout', '--force', branch]);
}

export async function findWorktree(
  repo: Repo,
  issue: number,
  branch: string,
): Promise<string | undefined> {
  const found = await holder(repo, branch);
  const path = worktreePath(repo, issue);
  if (found === undefined || found.main || !(await samePath(found.path, path))) {
    return undefined;
  }
  return path;
}

async function refuseOwnWorktree(repo: Repo, issue: number, branch: string): Promise<void> {
  const found = await holder(repo, branch);
  if (found?.main) {
    throw new Error(
      `the main worktree at ${found.path} has branch ${branch} checked out, so the issue cannot have its own worktree; check out another branch there and try again`,
    );
  }
  if (found !== undefined && !(await samePath(found.path, worktreePath(repo, issue)))) {
    throw new Error(
      `the worktree at ${found.path} has branch ${branch} checked out, so the issue cannot have its own worktree; check out another branch there and try again`,
    );
  }
}

async function releaseFromHunt(repo: Repo, branch: string): Promise<void> {
  const found = await holder(repo, branch);
  if (found !== undefined && !found.main && (await isHunt(repo, found.path))) {
    await gitWithoutHooks(found.path, ['checkout', '--detach']);
  }
}

async function isHunt(repo: Repo, path: string): Promise<boolean> {
  return samePath(path, huntPath(repo));
}

export async function samePath(first: string, second: string): Promise<boolean> {
  const real = (target: string) => realpath(target).catch(() => target);
  return (await real(first)) === (await real(second));
}

async function holder(
  repo: Repo,
  branch: string,
): Promise<{ path: string; main: boolean } | undefined> {
  const blocks = await worktreeBlocks(repo);
  const index = blocks.findIndex((lines) => lines.includes(`branch refs/heads/${branch}`));
  const lines = blocks[index];
  const path = lines === undefined ? undefined : worktreeLine(lines);
  return path === undefined ? undefined : { path, main: index === 0 };
}

export type ListedWorktree = { path: string; main: boolean; head: string; branch?: string };

export async function listWorktrees(repo: Repo): Promise<ListedWorktree[]> {
  return (await worktreeBlocks(repo)).flatMap((lines, index) => {
    const path = worktreeLine(lines);
    if (path === undefined) {
      return [];
    }
    const value = (prefix: string) =>
      lines.find((line) => line.startsWith(prefix))?.slice(prefix.length);
    const branch = value('branch refs/heads/');
    return [{ path, main: index === 0, head: value('HEAD ') ?? '', branch }];
  });
}

async function worktreeBlocks(repo: Repo): Promise<string[][]> {
  const list = await git(repo.root, ['worktree', 'list', '--porcelain']);
  return list.split('\n\n').map((block) => block.split('\n'));
}

function worktreeLine(lines: string[]): string | undefined {
  return lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length);
}

export async function removeWorktree(
  repo: Repo,
  path: string,
  options?: { force: boolean },
): Promise<boolean> {
  const force = options?.force ? ['--force'] : [];
  if (await succeeds(repo.root, [...SHOW_UNTRACKED, 'worktree', 'remove', ...force, path])) {
    return true;
  }
  try {
    return await removeCleanWorktreeWithSubmodules(repo, path);
  } catch {
    return false;
  }
}

async function removeCleanWorktreeWithSubmodules(repo: Repo, path: string): Promise<boolean> {
  const submodules = await initialisedSubmodules(path);
  if (submodules.length === 0) {
    return false;
  }
  if (!(await isClean(path))) {
    return false;
  }
  for (const submodule of submodules) {
    const location = join(path, submodule);
    if (!(await isClean(location)) || !(await isPublished(location))) {
      return false;
    }
  }
  return succeeds(repo.root, ['worktree', 'remove', '--force', path]);
}

async function initialisedSubmodules(path: string): Promise<string[]> {
  const status = await git(path, ['submodule', 'status', '--recursive']);
  const paths: string[] = [];
  for (const line of status.split('\n')) {
    if (line === '' || line.startsWith('-')) {
      continue;
    }
    const match = /^[ +U]?[0-9a-f]+ (.+)$/.exec(line);
    if (match === null) {
      continue;
    }
    const name = match[1]!;
    const description = name.endsWith(')') ? name.lastIndexOf(' (') : -1;
    paths.push(description === -1 ? name : name.slice(0, description));
  }
  return paths;
}

async function isClean(path: string): Promise<boolean> {
  return (
    (await git(path, [...SHOW_UNTRACKED, 'status', '--porcelain', '--ignore-submodules=none'])) ===
      '' && !(await hasCaseRenames(path))
  );
}

async function isPublished(path: string): Promise<boolean> {
  const remotes = (await git(path, ['remote'])).split('\n').filter(Boolean);
  const remoteRefs: string[] = [];
  for (const remote of remotes) {
    try {
      await gitFetch(path, [
        '--quiet',
        '--prune',
        remote,
        `+refs/heads/*:refs/remotes/${remote}/*`,
      ]);
    } catch {
      continue;
    }
    const refs = await git(path, [
      'for-each-ref',
      '--format=%(objectname)',
      `refs/remotes/${remote}`,
    ]);
    remoteRefs.push(...refs.split('\n').filter(Boolean));
  }
  if (remoteRefs.length === 0) {
    return false;
  }
  for (const commit of await localCommits(path)) {
    if (!(await contained(path, commit, remoteRefs))) {
      return false;
    }
  }
  return true;
}

async function localCommits(path: string): Promise<string[]> {
  const refs = await git(path, ['for-each-ref', '--format=%(refname)']);
  const names = [
    'HEAD',
    ...refs.split('\n').filter((name) => name !== '' && !name.startsWith('refs/remotes/')),
  ];
  const commits = new Set<string>();
  for (const name of names) {
    try {
      commits.add(await git(path, ['rev-parse', '--verify', `--quiet`, `${name}^{commit}`]));
    } catch {
      continue;
    }
  }
  return [...commits];
}

async function contained(path: string, commit: string, remoteRefs: string[]): Promise<boolean> {
  for (const remoteRef of remoteRefs) {
    if (await isAncestor(path, commit, remoteRef)) {
      return true;
    }
  }
  return false;
}
