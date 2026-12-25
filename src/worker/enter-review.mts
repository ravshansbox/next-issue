import { escalateAndFinish } from './handover.mts';
import { type Finished, ROUND_CONTINUE, type Round, type Run } from './job.mts';
import { landApproved, resumeLanding } from './land.mts';
import { pushBranch } from './branch-push.mts';
import { BranchConflict } from './git-land.mts';
import { reapplyFailedNote, reapplyMessage, restoreChange } from './revert.mts';
import { refuseUnlessPutBack } from './review.mts';
import { writeState } from '../shared/state.mts';
import { beforeBaseSettled, releaseSettled } from './unsettled.mts';

export async function settleRevertBeforeRefresh(job: Run): Promise<Finished | undefined> {
  const { context, state } = job;
  const settled = await beforeBaseSettled(state, context.base, () => settleRevert(job));
  if (settled instanceof BranchConflict) {
    job.checksFailed = true;
    return escalateAndFinish(job, reapplyFailedNote(job, settled), 'reapply conflict');
  }
  if (settled) {
    job.checksFailed = true;
    const { base } = context;
    return escalateAndFinish(
      job,
      `The run stopped during the revert of the change on ${base}. The harness reverted the change on ${base}.`,
      'revert stopped',
    );
  }
  return undefined;
}

export async function enterReview(job: Run): Promise<Round> {
  const { context, state } = job;
  const { ports } = context;
  await beforeBaseSettled(state, context.base, () => settlePush(job));
  const landed = state.landed?.at(-1);
  if (landed !== undefined || state.phase === 'approved') {
    await beforeBaseSettled(state, context.base, async () => {
      await ports.discardChanges(job.worktree, await ports.revision(job.worktree), job.branch);
    });
  }
  if (landed !== undefined) {
    return resumeLanding(job, landed);
  }
  if (state.phase === 'approved' && (await ports.revision(job.worktree)) === state.approvedHead) {
    return landApproved(job);
  }
  state.phase = 'review';
  state.approvedHead = undefined;
  await writeState(context.repo, state);
  return ROUND_CONTINUE;
}

async function settlePush(job: Run): Promise<void> {
  const { context, state, worktree } = job;
  const { repo, config, ports, base } = context;
  const sha = state.pushing;
  if (sha === undefined) {
    return;
  }
  if (await ports.isOnBase(worktree, base, config.remote, sha)) {
    state.landed = [...(state.landed ?? []), sha];
    state.halted = true;
  }
  state.pushing = undefined;
  releaseSettled(state);
  await writeState(repo, state);
}

export async function settleSquash(job: Run): Promise<void> {
  const { context, state, worktree, branch } = job;
  const sha = state.squashing;
  if (sha === undefined) {
    return;
  }
  if (job.handedOver) {
    await refuseUnlessPutBack(job, sha, 'the edits of its interrupted landing');
  }
  await context.ports.discardChanges(worktree, sha, branch);
  state.squashing = undefined;
  await writeState(context.repo, state);
}

async function settleRevert(job: Run): Promise<BranchConflict | boolean> {
  const { context, state, worktree, branch } = job;
  const { repo, config, ports, base } = context;
  const sha = state.reverted ?? state.reverting;
  if (sha === undefined) {
    return false;
  }
  let reverted = state.reverted !== undefined;
  if (!reverted) {
    reverted = await ports.isOnBase(worktree, base, config.remote, sha);
    if (reverted) {
      state.reverting = undefined;
      state.reverted = sha;
      restoreChange(state);
      await writeState(repo, state);
    }
  }
  if (!reverted) {
    state.reverting = undefined;
    releaseSettled(state);
    await writeState(repo, state);
    return false;
  }
  try {
    await ports.reapplyRevert(worktree, {
      base,
      remote: config.remote,
      branch,
      reverted: sha,
      reapply: reapplyMessage(job),
    });
  } catch (error) {
    if (error instanceof BranchConflict) {
      state.reverting = undefined;
      state.reverted = undefined;
      releaseSettled(state);
      await writeState(repo, state);
      return error;
    }
    throw error;
  }
  state.reverting = undefined;
  state.reverted = undefined;
  releaseSettled(state);
  await pushBranch(job);
  await writeState(repo, state);
  return true;
}
