import { hostname } from 'node:os';
import type { Cli } from '../shared/config.mts';
import type { Issue } from '../shared/github.mts';
import { handOverReply, writerComments } from './hand-over-comments.mts';
import { type Context, type Run, setNativeStatus, setStatus } from './job.mts';
import { machineLabel } from '../shared/labels.mts';
import { oneAtATime } from '../shared/lock.mts';
import { restoreSquashWorktree } from '../shared/worktree.mts';
import type { Recorder } from './observe.mts';
import { type IssueState, type PendingHandOver, writeState } from '../shared/state.mts';

type OpenedWorktree = { path: string; remoteHead: string; baseHead: string };

export async function openJob(
  context: Context,
  issue: Issue,
  cli: Cli,
  log: Recorder,
  state: IssueState,
  start: boolean,
  handedOver: boolean,
  pending?: PendingHandOver,
): Promise<Run | undefined> {
  const started = Date.now();
  const { repo, config } = context;
  const branch = state.branch;

  const claimed = await log.step('claim', { label: config.labels.inProgress }, async () => {
    await writeState(repo, handedOver ? { ...state, ...handOverMark(pending) } : state);
    await setStatus(context, issue.number, config.labels.inProgress);
    return context.ports.setMachineLabel(repo, issue.number, state.machineLabel);
  });
  if (!claimed) {
    return undefined;
  }
  state.machineLabel = machineLabel(hostname());
  await writeState(repo, handedOver ? { ...state, ...handOverMark(pending) } : state);
  await setNativeStatus(context, log, issue.number, 'In progress');

  const comments = await log.step('comments', {}, () => writerComments(context, log, issue.number));
  const reply = handedOver
    ? await log.step('reply', {}, () => handOverReply(context, issue.number, pending))
    : (state.answer ?? []);
  if (handedOver) {
    state.answer = reply;
    state.pendingHandOver = earlierPending(pending);
    await writeState(repo, state);
  }
  if (branch === context.base) {
    throw new Error(
      `the branch of issue #${issue.number} would be ${branch}, which is the default branch of the repository, so the issue cannot have its own branch`,
    );
  }
  if (state.squashing !== undefined) {
    await restoreSquashWorktree(repo, issue.number, branch, state.squashing);
  }
  const worktree = await openWorktree(context, issue, log, branch, start, state);
  const branchHead = leaseHead(state, worktree);
  const unseen = state.baseSeen === undefined && worktree.baseHead !== '';
  if (unseen) {
    state.baseSeen = worktree.baseHead;
  }
  if (state.fresh === true || state.branchHead !== branchHead || unseen) {
    delete state.fresh;
    state.branchHead = branchHead;
    await writeState(repo, state);
  }
  return {
    context,
    issue,
    cli,
    log,
    state,
    branch,
    worktree: worktree.path,
    comments,
    reply,
    started,
    mainBroken: false,
    checksFailed: false,
    repairing: false,
    handedOver,
    resumed: !start,
    earlierHandOver: state.pendingHandOver,
    baseHead: worktree.baseHead,
  };
}

function leaseHead(state: IssueState, worktree: OpenedWorktree): string {
  if (worktree.remoteHead === '') {
    return '';
  }
  const resets = state.reviewing ?? state.squashing ?? state.reverting;
  return resets === undefined ? worktree.remoteHead : (state.branchHead ?? worktree.remoteHead);
}

function handOverMark(pending: PendingHandOver | undefined): Partial<IssueState> {
  return pending === undefined ? { handedOver: true } : { pendingHandOver: pending };
}

function earlierPending(pending: PendingHandOver | undefined): PendingHandOver | undefined {
  if (pending === undefined) {
    return undefined;
  }
  const { labelled: _labelled, preserveWorktree: _preserveWorktree, ...earlier } = pending;
  return earlier;
}

async function openWorktree(
  context: Context,
  issue: Issue,
  log: Recorder,
  branch: string,
  start: boolean,
  state: IssueState,
): Promise<OpenedWorktree> {
  const { repo, config, ports } = context;
  const added = await log.step('worktree', { branch }, () =>
    oneAtATime(repo.root, () =>
      ports.addWorktree(
        repo,
        issue.number,
        branch,
        context.base,
        config.remote,
        start,
        state.branchRewrite,
      ),
    ),
  );
  if (!added.baseUpdated) {
    log.event('base.behind', { base: context.base });
  }
  return added;
}
