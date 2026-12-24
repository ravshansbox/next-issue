import { git } from '../shared/git.mts';
import { writeState } from '../shared/state.mts';
import { pushBranch } from './branch-push.mts';
import { type MergedBase, mergeBaseChange } from './conflict.mts';
import { commitMessage, fallbackTitle, type Finished, type Run } from './job.mts';
import { baseChangesBlock, capDiff } from './prompts.mts';
import { setUpMergedBase } from './worktree-setup.mts';

async function diffBetween(cwd: string, from: string, to: string): Promise<string> {
  try {
    return await git(cwd, [
      'diff',
      '--no-ext-diff',
      '--ignore-submodules=none',
      '--submodule=short',
      from,
      to,
    ]);
  } catch {
    return '';
  }
}

export async function baseChangesPrompt(
  maxChars: number,
  cwd: string,
  from: string,
  to: string,
): Promise<string> {
  return baseChangesBlock(capDiff(await diffBetween(cwd, from, to), maxChars));
}

export async function refreshBase(job: Run): Promise<Finished | undefined> {
  const { context, log, state, worktree } = job;
  const { ports, config, base } = context;
  const previous = state.baseSeen;
  const current = job.baseHead;
  if (!job.resumed || previous === undefined || current === undefined || previous === current) {
    return undefined;
  }
  if (await ports.isDirty(worktree)) {
    const subject =
      state.phase === 'claimed' && state.qaHead !== undefined
        ? fallbackTitle(job.issue)
        : (state.title ?? fallbackTitle(job.issue));
    const committed = await ports.commitAll(worktree, commitMessage(subject, job.issue), {
      hooks: false,
    });
    if (committed) {
      await pushBranch(job);
    }
  }
  const title = state.title;
  let result: MergedBase | Finished;
  try {
    result = await mergeBaseChange(job);
  } finally {
    if (title === undefined) {
      delete state.title;
    } else {
      state.title = title;
    }
  }
  if ('done' in result) {
    return result;
  }
  const setup = await setUpMergedBase(job, `after refreshing to ${base}`, result.merged);
  if (setup !== undefined) {
    return setup;
  }
  await ports.discardChanges(worktree, result.merged, job.branch);
  job.baseBriefing = await baseChangesPrompt(
    config.diffMaxChars,
    worktree,
    previous,
    result.target,
  );
  state.baseSeen = result.target;
  state.refreshedHead = result.merged;
  state.setupBase = result.merged;
  await writeState(context.repo, state);
  if (state.branchHead !== (await ports.revision(worktree))) {
    await pushBranch(job);
  }
  log.event('base.refresh', { base, from: previous, to: result.target });
  return undefined;
}
