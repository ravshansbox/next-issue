import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { devNull } from 'node:os';
import { join } from 'node:path';
import { message } from './errors.mts';
import { commitAll } from './git-commit.mts';
import {
  currentBranch,
  fetchBase,
  git,
  isAncestor,
  oneFetchAtATime,
  remoteRef,
  type Repo,
  revision,
  succeeds,
} from './git.mts';

type Worktree = {
  path: string;
  baseUpdated: boolean;
  remoteHead: string;
};

export class BranchFastForwardError extends Error {
  constructor(cause: unknown) {
    super(message(cause), { cause });
  }
}

export const WORKTREE_DIR = '.worktrees';

export function huntPath(repo: Repo): string {
  return join(repo.root, WORKTREE_DIR, 'next-issue-hunt');
}

function worktreePath(repo: Repo, issue: number): string {
  return join(repo.root, WORKTREE_DIR, `next-issue-${issue}`);
}

export async function addWorktree(
  repo: Repo,
  issue: number,
  branch: string,
  base: string,
  remote: string,
  start: boolean,
): Promise<Worktree> {
  const remoteBase = remoteRef(remote, base);
  const baseUpdated = await fastForwardBase(repo, base, remote);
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
      await git(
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
    try {
      await git(path, ['merge', '--ff-only', '--no-overwrite-ignore', remoteHead]);
    } catch (error) {
      throw new BranchFastForwardError(error);
    }
  }
  return { path, baseUpdated, remoteHead };
}

async function checkoutIssueBranch(path: string, args: string[]): Promise<void> {
  await git(path, [
    '-c',
    `core.hooksPath=${devNull}`,
    'checkout',
    '--no-overwrite-ignore',
    ...args,
  ]);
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
  const source = `refs/heads/${branch}`;
  const listed = await git(repo.root, ['ls-remote', '--refs', remote, source]);
  if (!listed.split('\n').some((line) => line.endsWith(`\t${source}`))) {
    return '';
  }
  const upstream = remoteRef(remote, branch);
  return oneFetchAtATime(async () => {
    await git(repo.root, ['fetch', remote, `+${source}:${upstream}`]);
    return git(repo.root, ['rev-parse', upstream]);
  });
}

export async function fastForwardBase(repo: Repo, base: string, remote: string): Promise<boolean> {
  await fetchBase(repo.root, base, remote);
  return updateBase(repo, base, remote);
}

async function updateBase(repo: Repo, base: string, remote: string): Promise<boolean> {
  const remoteBase = remoteRef(remote, base);
  const args =
    (await currentBranch(repo.root)) === base
      ? ['merge', '--ff-only', '--no-overwrite-ignore', remoteBase]
      : ['fetch', '.', `${remoteBase}:${base}`];
  return oneFetchAtATime(() => succeeds(repo.root, args));
}

export async function findWorktree(
  repo: Repo,
  issue: number,
  branch: string,
): Promise<string | undefined> {
  const found = await holder(repo, branch);
  if (
    found === undefined ||
    found.main ||
    !(await samePath(found.path, worktreePath(repo, issue)))
  ) {
    return undefined;
  }
  return found.path;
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
    await git(found.path, ['checkout', '--detach']);
  }
}

async function isHunt(repo: Repo, path: string): Promise<boolean> {
  return samePath(path, huntPath(repo));
}

async function samePath(first: string, second: string): Promise<boolean> {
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

async function worktreeBlocks(repo: Repo): Promise<string[][]> {
  const list = await git(repo.root, ['worktree', 'list', '--porcelain']);
  return list.split('\n\n').map((block) => block.split('\n'));
}

function worktreeLine(lines: string[]): string | undefined {
  return lines.find((line) => line.startsWith('worktree '))?.slice('worktree '.length);
}

export async function removeWorktree(repo: Repo, path: string): Promise<boolean> {
  return succeeds(repo.root, ['worktree', 'remove', path]);
}
