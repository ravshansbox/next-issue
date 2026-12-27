import { runStopped } from '../shared/children.mts';
import { pushBranch } from './branch-push.mts';
import { runFixer } from './fix.mts';
import { conflictDetail } from './conflict.mts';
import { BranchConflict } from './git-land.mts';
import { message } from '../shared/errors.mts';
import { commitMessage, fallbackTitle, type Run, titleSubject } from './job.mts';
import { updateLocalBase } from './local-base.mts';
import { outputBlock } from '../shared/text.mts';
import { type IssueState, writeState } from '../shared/state.mts';
import { UNSETTLED_NOTE, releaseSettled } from './unsettled.mts';

export async function revertFailedFix(job: Run): Promise<string> {
  if (!job.repairing || job.state.pushing !== undefined || (job.state.landed ?? []).length === 0) {
    return '';
  }
  job.repairing = false;
  return revertOrReport(job);
}

export async function revertOrReport(job: Run): Promise<string> {
  try {
    return await revert(job);
  } catch (error) {
    if (runStopped()) {
      throw error;
    }
    job.repairing = false;
    const { context, state } = job;
    if (state.reverted !== undefined) {
      state.reverted = undefined;
      releaseSettled(state);
      await writeState(context.repo, state);
      return ` ${reapplyFailedNote(job, error)}`;
    }
    if (error instanceof BranchConflict) {
      state.reverting = undefined;
      restoreChange(state);
      releaseSettled(state);
      await writeState(context.repo, state);
      return ` ${alreadyRevertedConflictNote(job, error)}`;
    }
    if (state.reverting !== undefined) {
      state.halted = true;
      await writeState(context.repo, state);
      return ` The revert of the change on ${context.base} failed: ${sentence(message(error))} The revert may be on \`${context.base}\`, and its checks were not awaited. ${UNSETTLED_NOTE}`;
    }
    return ` The revert of the change on ${job.context.base} failed: ${sentence(message(error))} The landed commits stay on ${job.context.base}.`;
  }
}

export function reapplyFailedNote(job: Run, error: unknown): string {
  const { branch, context } = job;
  return `The harness reverted the change on ${context.base}, but putting it back on branch ${branch} failed: ${sentence(message(error))} The unlanded work stays on branch ${branch} for a person to recover.`;
}

function alreadyRevertedConflictNote(job: Run, error: BranchConflict): string {
  const { branch, context } = job;
  return `The change is already reverted on ${context.base}, but putting it back on branch ${branch} failed: ${sentence(error.message)} The unlanded work stays on branch ${branch} for a person to recover.`;
}

export function sentence(text: string): string {
  return text.endsWith('.') ? text : `${text}.`;
}

export function reapplyMessage(job: Run): string {
  const { issue, state } = job;
  return commitMessage(state.changeTitle ?? state.title ?? fallbackTitle(issue), issue);
}

export function restoreChange(state: IssueState): void {
  state.landed = undefined;
  state.title = state.changeTitle ?? state.title;
  state.changeTitle = undefined;
  if (state.phase === 'approved') {
    state.phase = 'review';
  }
}

export async function revert(job: Run): Promise<string> {
  const { context, issue, log, state, branch, worktree } = job;
  const { repo, config, ports, base } = context;
  const shas = state.landed ?? [];
  const reverted = await log.step('revert', { base, shas }, () =>
    ports.revertOnBase(worktree, {
      base,
      remote: config.remote,
      branch,
      shas,
      message: commitMessage(titleSubject('revert', issue), issue),
      reapply: reapplyMessage(job),
      resolve: async (sha, files, unmarked) => {
        await runFixer(
          job,
          `git could not revert the commit ${sha} of this issue on ${base}, because a later change conflicts with it.`,
          conflictDetail(files, unmarked),
          [],
          'revert',
        );
      },
      pushing: async (sha) => {
        state.reverting = sha;
        await writeState(repo, state);
      },
      confirmed: async (sha) => {
        state.reverting = undefined;
        state.reverted = sha;
        restoreChange(state);
        await writeState(repo, state);
      },
    }),
  );
  if (reverted === 'failed' || typeof reverted === 'object') {
    state.reverting = undefined;
    await writeState(repo, state);
    const refusal =
      reverted === 'failed'
        ? ''
        : ` The remote refused permission to push the revert, so the harness did not try again. The error of git:${outputBlock(reverted.refused)}`;
    return ` The revert of the change on ${base} failed, so the landed commits stay on ${base}.${refusal}`;
  }
  restoreChange(state);
  if (reverted === 'already reverted') {
    state.reverting = undefined;
    releaseSettled(state);
    await pushBranch(job);
    await writeState(repo, state);
    return ` The change is already reverted on ${base}, so the harness pushed no revert.`;
  }
  await pushBranch(job);
  const updated = await updateLocalBase(job);
  if (updated === 'fetch-failed') {
    state.halted = true;
    await writeState(repo, state);
    return ` The harness reverted the change on ${base}. The revert may be on \`${base}\`, and its checks were not awaited. ${UNSETTLED_NOTE}`;
  }
  state.reverting = undefined;
  state.reverted = undefined;
  releaseSettled(state);
  await writeState(repo, state);
  return ` The harness reverted the change on ${base}.`;
}
