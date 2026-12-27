import { evenWhenStopped, refuseWhenStopped, runStopped } from '../shared/children.mts';
import { secondsToMs } from '../shared/durations.mts';
import { errorMatches } from '../shared/errors.mts';
import { run, succeeded } from '../shared/exec.mts';
import {
  fetchBase,
  GIT_NETWORK_FAULT,
  git,
  gitWithoutHooks,
  isAncestor,
  isDirty,
  isLanded,
  isOnBase,
  keepingIndexCase,
  oneFetchAtATime,
  remoteRef,
  revision,
  succeeds,
  worktreeTree,
} from '../shared/git.mts';
import { sleepBeforeRetry } from '../shared/gh.mts';
import {
  commitEverything,
  commitStaged,
  type Format,
  stageParentFiles,
} from '../shared/git-commit.mts';
import { hasConflictMarkers, unmergedFiles } from './git-merge.mts';

export class BranchConflict extends Error {
  readonly files: string[];

  constructor(files: string[]) {
    super(`the merge of the change back onto the branch conflicts in ${files.join(', ')}`);
    this.files = files;
  }
}

export const PUSH_TRIES = 3;

const REVERT_RETRY_WAIT_MS = secondsToMs(30);

const PERMISSION_REFUSAL =
  /permission to \S+ denied|permission denied \(|returned error: 40[13]|authentication failed|protected branch hook declined|repository rule violations/i;

async function stagedTreeMatches(cwd: string, target: string): Promise<boolean> {
  return (await git(cwd, ['write-tree'])) === (await git(cwd, ['rev-parse', `${target}^{tree}`]));
}

export async function squashOnto(
  cwd: string,
  target: string,
  message: string,
  format?: Format,
): Promise<boolean> {
  if ((await stagedTreeMatches(cwd, target)) && !(await isDirty(cwd))) {
    return false;
  }
  const head = await revision(cwd);
  await git(cwd, ['reset', '--soft', target]);
  try {
    if (await commitEverything(cwd, message, { format, staging: 'parentFiles' })) {
      return true;
    }
  } catch (error) {
    await evenWhenStopped(() => git(cwd, ['reset', '--soft', head]));
    throw error;
  }
  await evenWhenStopped(() => keepingIndexCase(cwd, () => git(cwd, ['reset', '--hard', head])));
  return false;
}

type Push = { pushed: true } | { pushed: false; error: string };

export async function pushToBase(
  cwd: string,
  remote: string,
  base: string,
  commit: string,
): Promise<Push> {
  const result = await oneFetchAtATime(() =>
    run('git', ['push', '--no-follow-tags', remote, `${commit}:refs/heads/${base}`], { cwd }),
  );
  return succeeded(result) ? { pushed: true } : { pushed: false, error: result.stderr };
}

export async function pushBranch(
  cwd: string,
  remote: string,
  branch: string,
  expected: string,
): Promise<Push> {
  const ref = `refs/heads/${branch}`;
  const lease = `--force-with-lease=${ref}:${expected}`;
  const result = await oneFetchAtATime(() =>
    run('git', ['push', '--no-verify', '--no-follow-tags', lease, remote, `HEAD:${ref}`], { cwd }),
  );
  return succeeded(result) ? { pushed: true } : { pushed: false, error: result.stderr };
}

export async function baseMoved(cwd: string, base: string, remote: string): Promise<boolean> {
  return !(await isAncestor(cwd, remoteRef(remote, base), 'HEAD'));
}

export type Revert = {
  base: string;
  remote: string;
  branch: string;
  shas: string[];
  message: string;
  reapply: string;
  pushing: (sha: string) => Promise<void>;
  confirmed: (sha: string) => Promise<void>;
  resolve?: (sha: string, files: string[], unmarked: string[]) => Promise<void>;
};

type Reverted = 'pushed' | 'failed' | 'already reverted' | { refused: string };

export function revertOnBase(cwd: string, revert: Revert): Promise<Reverted> {
  return keepingIndexCase(cwd, () => revertKeepingBranch(cwd, revert));
}

async function revertKeepingBranch(cwd: string, revert: Revert): Promise<Reverted> {
  let reverted: Reverted;
  try {
    reverted = await pushRevert(cwd, revert);
  } catch (error) {
    await putBranchBack(cwd, revert.branch).catch(() => undefined);
    throw error;
  }
  if (reverted === 'failed' || typeof reverted === 'object') {
    await putBranchBack(cwd, revert.branch);
  }
  return reverted;
}

function putBranchBack(cwd: string, branch: string): Promise<void> {
  return evenWhenStopped(async () => {
    await succeeds(cwd, ['revert', '--abort']);
    await succeeds(cwd, ['cherry-pick', '--abort']);
    await succeeds(cwd, ['merge', '--abort']);
    await gitWithoutHooks(cwd, ['checkout', '--force', branch]);
  });
}

type Reapply = Pick<Revert, 'base' | 'remote' | 'branch' | 'reapply'> & {
  reverted: string;
};

export function reapplyRevert(cwd: string, reapply: Reapply): Promise<boolean> {
  return keepingIndexCase(cwd, () => reapplyOnBranch(cwd, reapply));
}

async function reapplyOnBranch(cwd: string, reapply: Reapply): Promise<boolean> {
  const { base, remote, branch, reverted } = reapply;
  if ((await isAncestor(cwd, reverted, 'HEAD')) && !(await isLanded(cwd, base, remote))) {
    return false;
  }
  await gitWithoutHooks(cwd, ['checkout', '--force', '--detach', reverted]);
  await git(cwd, ['clean', '-fd']);
  try {
    await commitReapply(cwd, reverted, reapply.reapply, branch);
  } catch (error) {
    await putBranchBack(cwd, branch).catch(() => undefined);
    throw error;
  }
  return true;
}

async function commitReapply(
  cwd: string,
  reverted: string,
  message: string,
  branch: string,
): Promise<void> {
  await git(cwd, ['revert', '--no-commit', reverted]);
  await commitOnBranch(cwd, message, branch);
}

async function commitOnBranch(cwd: string, message: string, branch: string): Promise<void> {
  await commitStaged(cwd, message, { hooks: false });
  const reapply = await revision(cwd);
  const existing = await existingHead(cwd, branch);
  if (existing === undefined || (await isAncestor(cwd, existing, reapply))) {
    await gitWithoutHooks(cwd, ['checkout', '-B', branch]);
    return;
  }
  await gitWithoutHooks(cwd, ['checkout', branch]);
  if (await isAncestor(cwd, reapply, existing)) {
    return;
  }
  try {
    await git(cwd, ['merge', '--no-ff', '--no-verify', '-m', message, reapply]);
  } catch (error) {
    const files = await unmergedFiles(cwd).catch(() => []);
    if (files.length === 0) {
      throw error;
    }
    await git(cwd, ['merge', '--abort']);
    throw new BranchConflict(files);
  }
}

async function existingHead(cwd: string, branch: string): Promise<string | undefined> {
  const ref = `refs/heads/${branch}`;
  if (!(await succeeds(cwd, ['rev-parse', '--verify', '--quiet', ref]))) {
    return undefined;
  }
  return git(cwd, ['rev-parse', '--verify', ref]);
}

export function isRevertedOnBase(
  cwd: string,
  { base, remote, branch, shas }: Pick<Revert, 'base' | 'remote' | 'branch' | 'shas'>,
): Promise<boolean> {
  return keepingIndexCase(cwd, async () => {
    const target = await fetchBase(cwd, base, remote);
    try {
      return (await trialRevert(cwd, target, shas))?.reverted === true;
    } finally {
      await putBranchBack(cwd, branch);
    }
  });
}

async function stageRevert(cwd: string, target: string, shas: string[]): Promise<boolean> {
  await gitWithoutHooks(cwd, ['checkout', '--force', '--detach', target]);
  await git(cwd, ['clean', '-fd']);
  return succeeds(cwd, ['revert', '--no-commit', ...shas.toReversed()]);
}

type Trial = { commit: string; reverted: boolean };

async function trialRevert(
  cwd: string,
  target: string,
  shas: string[],
): Promise<Trial | undefined> {
  const landed = shas.at(-1)!;
  const newer = await git(cwd, ['rev-list', '--first-parent', `${landed}..${target}`]);
  for (const commit of [target, ...newer.split('\n').slice(1)]) {
    if (commit !== target && !(await isAncestor(cwd, landed, commit))) {
      break;
    }
    if (await stageRevert(cwd, commit, shas)) {
      return { commit, reverted: await stagedTreeMatches(cwd, commit) };
    }
    await succeeds(cwd, ['revert', '--quit']);
  }
  return undefined;
}

async function worktreeEntries(cwd: string, files: string[]): Promise<string[]> {
  if (files.length === 0) {
    return [];
  }
  const tree = await worktreeTree(cwd);
  return Promise.all(files.map((file) => git(cwd, ['ls-tree', tree, '--', file])));
}

async function resolveRevert(
  cwd: string,
  target: string,
  shas: string[],
  resolve: NonNullable<Revert['resolve']>,
): Promise<boolean> {
  await gitWithoutHooks(cwd, ['checkout', '--force', '--detach', target]);
  await git(cwd, ['clean', '-fd']);
  for (const sha of shas.toReversed()) {
    if (await succeeds(cwd, ['-c', 'merge.conflictStyle=diff3', 'revert', '--no-commit', sha])) {
      continue;
    }
    const files = await unmergedFiles(cwd);
    if (files.length === 0) {
      return false;
    }
    const unmarked: string[] = [];
    for (const file of files) {
      if (!(await hasConflictMarkers(cwd, [file], target))) {
        unmarked.push(file);
      }
    }
    const before = await worktreeEntries(cwd, unmarked);
    await resolve(sha, files, unmarked);
    const after = await worktreeEntries(cwd, unmarked);
    const untouched = before.some((entry, index) => entry !== '' && entry === after[index]);
    if (untouched || (await hasConflictMarkers(cwd, files, target))) {
      return false;
    }
    await stageParentFiles(cwd);
    await succeeds(cwd, ['revert', '--quit']);
  }
  return !(await stagedTreeMatches(cwd, target));
}

async function onceReachable<T>(work: () => Promise<T>): Promise<T> {
  for (;;) {
    try {
      return await work();
    } catch (error) {
      if (runStopped() || !errorMatches(error, GIT_NETWORK_FAULT)) {
        throw error;
      }
      await sleepBeforeRetry(REVERT_RETRY_WAIT_MS);
      if (runStopped()) {
        throw error;
      }
    }
  }
}

async function pushRevert(cwd: string, revert: Revert): Promise<Reverted> {
  const { base, remote, branch, shas, message, reapply, pushing, confirmed, resolve } = revert;
  let resolved: { target: string; commit: string } | undefined;
  for (let attempt = 1; attempt <= PUSH_TRIES; attempt += 1) {
    const target = await onceReachable(() => fetchBase(cwd, base, remote));
    const head = await git(cwd, ['rev-parse', target]);
    const trial = resolved?.target === head ? undefined : await trialRevert(cwd, target, shas);
    const conflicted = trial === undefined || (!trial.reverted && trial.commit !== target);
    if (trial?.reverted === true) {
      await git(cwd, ['revert', '--abort']);
      await git(cwd, ['cherry-pick', '--no-commit', ...shas]);
      await commitOnBranch(cwd, reapply, branch);
      return 'already reverted';
    }
    let reverted: string;
    if (conflicted && resolved?.target === head) {
      reverted = resolved.commit;
      await gitWithoutHooks(cwd, ['checkout', '--force', '--detach', reverted]);
    } else {
      if (
        conflicted &&
        (resolve === undefined || !(await resolveRevert(cwd, head, shas, resolve)))
      ) {
        return 'failed';
      }
      await commitStaged(cwd, message, { hooks: false });
      reverted = await revision(cwd);
      if (conflicted) {
        resolved = { target: head, commit: reverted };
      }
    }
    await pushing(reverted);
    const push = await pushToBase(cwd, remote, base, reverted);
    if (push.pushed || (await onceReachable(() => isOnBase(cwd, base, remote, reverted)))) {
      await confirmed(reverted);
      await commitReapply(cwd, reverted, reapply, branch);
      return 'pushed';
    }
    if (PERMISSION_REFUSAL.test(push.error)) {
      return { refused: push.error };
    }
    if (GIT_NETWORK_FAULT.test(push.error)) {
      await sleepBeforeRetry(REVERT_RETRY_WAIT_MS);
      refuseWhenStopped();
      attempt -= 1;
    } else if (!(await baseMoved(cwd, base, remote))) {
      return 'failed';
    }
  }
  return 'failed';
}
