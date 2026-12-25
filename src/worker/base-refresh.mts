import { git } from '../shared/git.mts';
import { hasLabel, NO_FAILING_TEST_LABEL } from '../shared/labels.mts';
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

async function withoutQaEdits(
  job: Run,
  previous: string,
  { target, merged }: MergedBase,
): Promise<string> {
  const { context, state, worktree } = job;
  const { ports, config, base } = context;
  const commit = state.qaKeptCommit!;
  const keptOn = `${commit}^`;
  if (await ports.isAncestor(worktree, keptOn, previous)) {
    return target;
  }
  const message = `chore: merge ${config.remote}/${base}`;
  return (
    (await ports.mergeCommits(worktree, keptOn, target, message)) ??
    ports.revertInMerge(worktree, merged, commit, target, message)
  );
}

export async function refreshBase(job: Run): Promise<Finished | undefined> {
  const { context, log, state, worktree } = job;
  const { ports, config, base } = context;
  const previous = state.baseSeen;
  const current = job.baseHead;
  if (!job.resumed || previous === undefined || current === undefined || previous === current) {
    return undefined;
  }
  const unfinishedQa =
    state.phase === 'claimed' &&
    state.qaReply === undefined &&
    !hasLabel(job.issue.labels, NO_FAILING_TEST_LABEL);
  const head = await ports.revision(worktree);
  let keepsQaEdits = unfinishedQa && (state.qaKeptHead === undefined || state.qaKeptHead === head);
  if (!keepsQaEdits) {
    delete state.qaKeptHead;
    delete state.qaKeptCommit;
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
      if (keepsQaEdits) {
        state.qaKeptHead = await ports.revision(worktree);
        state.qaKeptCommit ??= state.qaKeptHead;
        await writeState(context.repo, state);
      }
      await pushBranch(job);
    }
  }
  const title = state.title;
  if (state.phase === 'approved' && (await ports.revision(worktree)) !== state.approvedHead) {
    state.phase = 'review';
    state.approvedHead = undefined;
    await writeState(context.repo, state);
  }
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
  keepsQaEdits = state.qaKeptHead !== undefined;
  if (keepsQaEdits) {
    state.qaKeptHead = result.merged;
    await writeState(context.repo, state);
  }
  const setup = await setUpMergedBase(job, `after refreshing to ${base}`, result.merged);
  if (setup !== undefined) {
    return setup;
  }
  await ports.discardChanges(worktree, result.merged, job.branch);
  if (keepsQaEdits) {
    await ports.resetKeepingEdits(worktree, await withoutQaEdits(job, previous, result));
    delete state.qaKeptHead;
    delete state.qaKeptCommit;
  }
  job.baseBriefing = await baseChangesPrompt(
    config.diffMaxChars,
    worktree,
    previous,
    result.target,
  );
  state.baseSeen = result.target;
  await writeState(context.repo, state);
  if (state.branchHead !== (await ports.revision(worktree))) {
    await pushBranch(job);
  }
  log.event('base.refresh', { base, from: previous, to: result.target });
  return undefined;
}
