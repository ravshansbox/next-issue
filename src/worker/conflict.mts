import { parseCommitSubject } from './agent-reply.mts';
import { refundIfCut, spendBudget } from './budget.mts';
import type { Format } from '../shared/git-commit.mts';
import type { Merge } from './git-merge.mts';
import { commitWork, fixNote, runFixer } from './fix.mts';
import { newerBasePasses } from './gate.mts';
import { escalateAndFinish, finishDone, landedNote } from './handover.mts';
import { AgentChangedHead, fallbackTitle, type Finished, type Run } from './job.mts';
import { writeState } from '../shared/state.mts';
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
    if (unmarked.length > 0) {
      await ports.abortMerge(worktree, before, job.branch);
      return escalateAndFinish(
        job,
        `The change conflicts with ${base} in files that hold no conflict marker, such as a deleted, renamed or binary file: ${unmarked.join(', ')}.`,
        'merge conflict',
      );
    }
    const merged = await mergeBase(job, { before, target, files, branch: job.branch });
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
  return undefined;
}

async function baseAlreadyFixed(job: Run): Promise<boolean> {
  const { context, state, branch, worktree } = job;
  const { config, ports, base } = context;
  const shas = state.landed ?? [];
  const landed = shas.at(-1);
  if (!job.repairing || landed === undefined || !(await newerBasePasses(job, landed))) {
    return false;
  }
  const change = { base, remote: config.remote, branch, shas };
  return !(await ports.isRevertedOnBase(worktree, change));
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

async function mergeBase(job: Run, merge: Merge): Promise<Finished | undefined> {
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
  if (!(await resolve(job, merge))) {
    await ports.abortMerge(worktree, before, job.branch);
    return escalateAndFinish(
      job,
      `The fixer left the conflict with ${base} unresolved.`,
      'merge conflict',
    );
  }
  return undefined;
}

function fixConflict(job: Run, files: string[]): Promise<string> {
  const reason = `The change conflicts with ${job.context.base}.`;
  return runFixer(job, reason, files.join('\n'), [], 'conflict');
}

async function resolve(job: Run, merge: Merge): Promise<boolean> {
  const { context, worktree } = job;
  const { before, files } = merge;
  const { config, ports } = context;
  try {
    const fixAndCommit = async (): Promise<boolean> => {
      const text = files.length > 0 ? await fixConflict(job, files) : '';
      const subject = parseCommitSubject(text, `chore: merge ${config.remote}/${context.base}`);
      return commitWork(job, before, subject, 'fixer', {
        commit: (cwd, message) => ports.commitMerge(cwd, merge, message),
        ...(files.length > 0 ? { note: fixNote('conflict', text) } : {}),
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
