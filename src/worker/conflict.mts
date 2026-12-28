import { parseCommitSubject } from './agent-reply.mts';
import { refundIfCut, spendBudget } from './budget.mts';
import type { Format } from '../shared/git-commit.mts';
import type { Merge } from './git-merge.mts';
import type { AgentResult } from './agents.mts';
import { commitWork, fixNote, runFixer } from './fix.mts';
import { isLandedChangeReverted, newerBaseResult, revertedOnBase } from './gate.mts';
import { escalateAndFinish, finishDone, landedNote } from './handover.mts';
import { AgentChangedHead, fallbackTitle, type Finished, type Run } from './job.mts';
import { writeState } from '../shared/state.mts';
import { heldOnBase } from './unsettled.mts';
import { setUpMergedBase } from './worktree-setup.mts';

export type MergedBase = { target: string; merged: string };

export async function mergeBaseChange(job: Run): Promise<MergedBase | Finished> {
  const { context, log, worktree } = job;
  const { config, ports, base } = context;
  const before = await ports.revision(worktree);
  const { target, files, unmarked } = await log.step('rebase', { base }, () =>
    ports.startMerge(worktree, base, config.remote),
  );
  if (files !== undefined) {
    if (files.length > 0) {
      log.event('rebase.conflicts', { files });
    }
    const answered = job.reply.length > 0 && heldOnBase(job.state, base) === '';
    if (unmarked.length > 0 && !answered) {
      await ports.abortMerge(worktree, before, job.branch);
      return escalateAndFinish(
        job,
        `The change conflicts with ${base} in files that hold no conflict marker, such as a deleted, renamed or binary file: ${unmarked.join(', ')}.`,
        'merge conflict',
      );
    }
    const merge = { before, target, files, branch: job.branch };
    const merged = await mergeBase(job, merge, unmarked);
    if (merged !== undefined) {
      return merged;
    }
  }
  return { target, merged: await ports.revision(worktree) };
}

export async function rebase(job: Run): Promise<Finished | undefined> {
  const { context, issue, state, worktree } = job;
  const { config, ports, base } = context;
  const title = state.title ?? fallbackTitle(issue);
  const result = await mergeBaseChange(job);
  if ('done' in result) {
    return result;
  }
  const { target, merged } = result;
  state.title = title;
  const setup = await setUpMergedBase(job, `after the merge of ${base}`, merged);
  if (setup !== undefined) {
    return setup;
  }
  await ports.discardChanges(worktree, merged, job.branch);
  const squashed = await commitWork(job, merged, title, 'fixer', {
    commit: (cwd, message, format) => squash(job, cwd, target, message, format),
  });
  if (!squashed) {
    if (await baseAlreadyFixed(job)) {
      job.repairing = false;
      delete state.halted;
      return finishDone(job, landedNote(job));
    }
    return escalateAndFinish(
      job,
      `The change holds nothing that ${config.remote}/${base} does not already hold.`,
      'empty change',
    );
  }
  if (job.repairing && (await isLandedChangeReverted(job))) {
    return revertedOnBase(
      job,
      `The change was reverted on ${base} while the fixer repaired its failed checks, so the harness did not push the repair.`,
    );
  }
  return undefined;
}

async function baseAlreadyFixed(job: Run): Promise<boolean> {
  const landed = job.state.landed?.at(-1);
  return job.repairing && landed !== undefined && (await newerBaseResult(job, landed)) === 'pass';
}

async function squash(
  job: Run,
  cwd: string,
  target: string,
  message: string,
  format: Format,
): Promise<boolean> {
  const { context, state } = job;
  state.squashing = await context.ports.revision(cwd);
  await writeState(context.repo, state);
  try {
    return await context.ports.squashOnto(cwd, target, message, format);
  } finally {
    state.squashing = undefined;
  }
}

async function mergeBase(
  job: Run,
  merge: Merge,
  unmarked: string[],
): Promise<Finished | undefined> {
  const { before, files } = merge;
  const { context, worktree } = job;
  const { config, ports, base } = context;
  if (files.length > 0) {
    const exhausted = await spendBudget(
      job,
      'ciFixes',
      `The change conflicts with ${base}, and the limit of ${config.maxCiFixes} check fixes was reached.`,
      'merge conflict',
      () => ports.abortMerge(worktree, before, job.branch),
    );
    if (exhausted) {
      return exhausted;
    }
  }
  if (!(await resolve(job, merge, unmarked))) {
    await ports.abortMerge(worktree, before, job.branch);
    return escalateAndFinish(
      job,
      `The fixer left the conflict with ${base} unresolved.`,
      'merge conflict',
    );
  }
  return undefined;
}

export function conflictDetail(files: string[], unmarked: string[]): string {
  const listed = files.join('\n');
  return unmarked.length > 0
    ? `${listed}\n\nFiles that hold no conflict marker:\n${unmarked.join('\n')}`
    : listed;
}

function fixConflict(job: Run, files: string[], unmarked: string[]): Promise<AgentResult> {
  const reason = `The change conflicts with ${job.context.base}.`;
  return runFixer(job, reason, conflictDetail(files, unmarked), [], 'conflict');
}

async function resolve(job: Run, merge: Merge, unmarked: string[]): Promise<boolean> {
  const { context, worktree } = job;
  const { before, files } = merge;
  const { config, ports } = context;
  try {
    const fixAndCommit = async (): Promise<boolean> => {
      const result = files.length > 0 ? await fixConflict(job, files, unmarked) : undefined;
      const text = result?.text ?? '';
      const subject = parseCommitSubject(text, `chore: merge ${config.remote}/${context.base}`);
      return commitWork(job, before, subject, 'fixer', {
        commit: (cwd, message) => ports.commitMerge(cwd, merge, message),
        ...(result === undefined ? {} : { note: fixNote('conflict', result) }),
      });
    };
    return await (files.length > 0 ? refundIfCut(job, 'ciFixes', fixAndCommit) : fixAndCommit());
  } catch (error) {
    if (!(error instanceof AgentChangedHead)) {
      await ports.abortMerge(worktree, before, job.branch);
    }
    throw error;
  }
}
