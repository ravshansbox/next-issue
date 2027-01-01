import { runStopped } from '../shared/children.mts';
import { type Cli, leftoverLabels } from '../shared/config.mts';
import { elapsedMs } from '../shared/durations.mts';
import { message } from '../shared/errors.mts';
import { commitLink } from '../shared/gh.mts';
import type { Issue } from '../shared/github.mts';
import { HAND_OVER, threadEnd } from './hand-over-comments.mts';
import { hasLabel } from '../shared/labels.mts';
import { type Context, type Finished, type Run, setStatus } from './job.mts';
import { oneAtATime } from '../shared/lock.mts';
import type { Recorder } from './observe.mts';
import type { Fields } from '../shared/render.mts';
import { revertFailedFix } from './revert.mts';
import { blockedSkip, githubOutage, logIssueError } from './skip.mts';
import { dropState, type IssueState, type PendingHandOver, writeState } from '../shared/state.mts';
import type { IssueReport, Outcome } from '../shared/summary.mts';
import { agentHeading, COMMENT_CUT, fitComment } from '../shared/text.mts';
import { BranchFastForwardError } from '../shared/worktree.mts';
import { blocksLanding, heldOnBase, UnsettledBase } from './unsettled.mts';

export async function escalateAndFinish(
  job: Run,
  note: string,
  reason: string,
  preserveWorktree = false,
): Promise<Finished> {
  const reverted = preserveWorktree ? '' : await revertFailedFix(job);
  if (!preserveWorktree && !job.handedOver) {
    await putBackBeforeHandOver(job.context, job.log, job.issue, job.state, job.worktree);
  }
  let labelSeen: boolean;
  try {
    labelSeen = await handOver(
      job.context,
      job.log,
      job.issue.number,
      job.state,
      `${note}${savedIn(job.aside)}${reverted}`,
      job.earlierHandOver,
      preserveWorktree,
    );
  } catch (error) {
    if ((!preserveWorktree && !job.mainBroken && !job.checksFailed) || runStopped()) {
      throw error;
    }
    const failure = message(error);
    job.log.event('hand-over.error', { reason, error: failure });
    const report = await finish(
      job,
      'error',
      `${reason}; the hand-over failed: ${failure}`,
      preserveWorktree,
    );
    return {
      done: true,
      report: { ...report, ...githubOutage(error) },
    };
  }
  const report = await finish(job, 'needs-human', reason, preserveWorktree);
  return { done: true, report: { ...report, ...(labelSeen ? { labelSeen } : {}) } };
}

function savedIn(aside: string | undefined): string {
  return aside === undefined
    ? ''
    : ` The fixer left a change behind; it is saved in the branch \`${aside}\`.`;
}

export async function finishDone(job: Run, note?: string): Promise<Finished> {
  const { context, issue } = job;
  if (issue.closed !== true) {
    const { state } = job;
    state.closing = true;
    if (note !== undefined) {
      state.doneNote = note;
    }
    await writeState(context.repo, state);
    if (state.doneNote !== undefined) {
      const body = fitComment(state.doneNote, COMMENT_CUT);
      const posted = (await context.ports.threadComments(context.repo, issue.number)).some(
        (comment) => comment.body === body,
      );
      if (!posted) {
        await context.ports.commentOnIssue(context.repo, issue.number, body);
      }
      delete state.doneNote;
      await writeState(context.repo, state);
    }
    await setStatus(context, issue.number, context.config.labels.done);
    await context.ports.closeIssue(context.repo, issue.number);
  }
  return { done: true, report: await finish(job, 'done') };
}

export function landedNote(job: Run): string | undefined {
  const landed = job.state.landed ?? [];
  if (landed.length === 0) {
    return undefined;
  }
  const links = landed.map((sha) => `- ${commitLink(job.context.repo, sha)}`);
  return `${agentHeading('Worker', 'landed')}\n\n${links.join('\n')}`;
}

export async function finishClosing(
  context: Context,
  issue: Issue,
  cli: Cli,
  log: Recorder,
  state: IssueState,
  started: number,
): Promise<IssueReport> {
  const job: Run = {
    context,
    issue,
    cli,
    log,
    state,
    branch: state.branch,
    worktree: '',
    comments: [],
    reply: [],
    started,
    mainBroken: false,
    checksFailed: false,
    repairing: false,
    handedOver: false,
    resumed: false,
  };
  return (await finishDone(job)).report;
}

export async function withdrawnReport(job: Run): Promise<Finished | undefined> {
  const { context, issue, log, state } = job;
  const { repo, ports } = context;
  const fresh = await ports.viewIssue(repo, issue.number);
  if (!fresh.open) {
    return { done: true, report: await dropClosed(context, log, issue, state) };
  }
  const blockers = await ports.openBlockers(repo, issue.number);
  if (blockers.length === 0) {
    return undefined;
  }
  return {
    done: true,
    report: { ...jobReport(job, 'skipped'), ...blockedSkip(log, issue, blockers) },
  };
}

export async function dropClosed(
  context: Context,
  log: Recorder,
  issue: Issue,
  saved: IssueState | undefined,
): Promise<IssueReport> {
  log.event('issue.drop', { title: issue.title, reason: 'closed' });
  if (saved !== undefined && blocksLanding(saved, context.base)) {
    log.event('land.released', { held: heldOnBase(saved, context.base), reason: 'closed' });
  }
  if (saved !== undefined) {
    await removeLeftovers(context, log, issue.number, saved);
  }
  await attempt(log, {}, () => dropState(context.repo, issue.number));
  return {
    issue: issue.number,
    outcome: 'skipped',
    reason: 'closed',
    ciFixes: 0,
    reviewRounds: 0,
    ms: 0,
  };
}

async function removeLeftovers(
  context: Context,
  log: Recorder,
  issue: number,
  saved: IssueState,
): Promise<void> {
  const { repo, ports, config } = context;
  if (openedOwnWorktree(saved)) {
    const { branch } = saved;
    await attempt(log, {}, async () => {
      const path = await ports.linkedWorktree(repo, issue);
      if (path !== undefined) {
        await removeOrKeep(context, log, 'worktree.kept', { path }, () =>
          ports.removeWorktree(repo, path, { force: true }),
        );
      }
    });
    await attempt(log, { branch }, async () => {
      for (const { name, sha } of await ports.issueBranches(repo, branch)) {
        if (name === context.base) {
          continue;
        }
        await attempt(log, { branch: name }, async () => {
          const fields = { branch: name };
          if (
            await removeOrKeep(context, log, 'branch.kept', fields, () =>
              ports.deleteBranch(repo, name),
            )
          ) {
            log.event('branch.removed', { branch: name, sha });
          }
        });
      }
    });
    await attempt(log, { branch, remote: config.remote }, async () => {
      if (branch === context.base) {
        return;
      }
      const sha = await ports.remoteBranchHead(repo, config.remote, branch);
      if (
        sha !== '' &&
        (await removeOrKeep(context, log, 'branch.remote-kept', { branch }, () =>
          ports.deleteRemoteBranch(repo, config.remote, branch, sha),
        ))
      ) {
        log.event('branch.remote-removed', { branch, sha });
      }
    });
  }
  const labels = leftoverLabels(config);
  await attempt(log, { labels }, () => ports.removeLabels(repo, issue, labels));
}

async function attempt(log: Recorder, fields: Fields, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    log.event('drop.error', { ...fields, error: message(error) });
  }
}

export function stop(job: Run, reason?: string): IssueReport {
  job.log.event('issue.stop', { phase: job.state.phase, reason });
  return jobReport(job, 'stopped', reason);
}

export function stopNow(
  log: Recorder,
  issue: Issue,
  state: IssueState,
  started: number,
  reason?: string,
): IssueReport {
  log.event('issue.stop', { phase: state.phase, reason });
  return issueReport(issue.number, 'stopped', state, started, reason);
}

export function jobReport(job: Run, outcome: Outcome, reason?: string): IssueReport {
  return issueReport(job.issue.number, outcome, job.state, job.started, reason);
}

function issueReport(
  issue: number,
  outcome: Outcome,
  state: IssueState,
  started: number,
  reason?: string,
): IssueReport {
  return {
    issue,
    outcome,
    reason,
    ciFixes: state.ciFixes,
    reviewRounds: state.reviewRounds,
    ms: elapsedMs(started),
  };
}

export async function finish(
  job: Run,
  outcome: Outcome,
  reason?: string,
  preserveWorktree = false,
): Promise<IssueReport> {
  const { context, issue, log, branch } = job;
  const { repo } = context;
  if (!preserveWorktree) {
    await cleanUp(context, log, issue.number, branch);
  }
  if (outcome === 'done') {
    await deleteBranches(context, log, job.state);
    await dropState(repo, issue.number);
  }
  return jobReport(job, outcome, reason);
}

async function deleteBranches(context: Context, log: Recorder, state: IssueState): Promise<void> {
  const { repo, ports, config } = context;
  const { branch } = state;
  if (branch !== context.base) {
    await removeOrKeep(context, log, 'branch.remote-kept', { branch }, () =>
      ports.deleteRemoteBranch(repo, config.remote, branch, state.branchHead ?? ''),
    );
  }
  const names = [branch, ...(await ports.disputeBranches(repo, branch))];
  for (const name of names.filter((name) => name !== context.base)) {
    await removeOrKeep(context, log, 'branch.kept', { branch: name }, () =>
      ports.deleteBranch(repo, name),
    );
  }
}

async function removeOrKeep(
  context: Context,
  log: Recorder,
  kind: string,
  fields: Fields,
  remove: () => Promise<boolean>,
): Promise<boolean> {
  const removed = await oneAtATime(context.repo.root, remove);
  if (!removed) {
    log.event(kind, fields);
  }
  return removed;
}

function openedOwnWorktree(state: IssueState | undefined): state is IssueState {
  return state !== undefined && state.fresh !== true;
}

async function cleanUp(
  context: Context,
  log: Recorder,
  issue: number,
  branch: string,
): Promise<void> {
  const { repo, ports } = context;
  try {
    const path = await ports.findWorktree(repo, issue, branch);
    if (path === undefined) {
      return;
    }
    await removeOrKeep(context, log, 'worktree.kept', { path }, () =>
      ports.removeWorktree(repo, path),
    );
  } catch (error) {
    log.event('worktree.error', { error: message(error) });
  }
}

export async function putBackBeforeHandOver(
  context: Context,
  log: Recorder,
  issue: Issue,
  state: IssueState,
  worktree?: string,
): Promise<void> {
  const target = state.reviewing ?? state.squashing;
  if (target === undefined || state.branch === context.base) {
    return;
  }
  const { repo, ports } = context;
  try {
    const path =
      worktree !== undefined && worktree !== ''
        ? worktree
        : await ports.findWorktree(repo, issue.number, state.branch);
    if (path === undefined) {
      return;
    }
    await ports.discardChanges(path, target, state.branch);
    state.reviewing = undefined;
    state.squashing = undefined;
    log.event('hand-over.put-back', { branch: state.branch, target });
  } catch (error) {
    log.event('hand-over.put-back-failed', { branch: state.branch, error: message(error) });
  }
}

async function handOver(
  context: Context,
  log: Recorder,
  issue: number,
  state: IssueState,
  reason: string,
  earlier?: PendingHandOver,
  preserveWorktree = false,
): Promise<boolean> {
  const { repo, ports, config } = context;
  const first = preserveWorktree
    ? { reason, preserveWorktree }
    : (earlier ?? state.pendingHandOver);
  const keptReason = first?.reason ?? reason;
  const commentReason = keptReason === reason ? keptReason : `${keptReason}\n\n${reason}`;
  log.event('hand-over', { reason: keptReason });
  const {
    pendingHandOver: _pending,
    closing: _closing,
    answer: _answer,
    qaAnswered: _qaAnswered,
    ...taken
  } = state;
  let pending: PendingHandOver | undefined = first;
  let labelSeen: boolean;
  try {
    const since =
      first?.since ??
      (await threadEnd(context, issue)) ??
      (preserveWorktree ? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z') : undefined);
    pending = { ...first, reason: keptReason, ...(since === undefined ? {} : { since }) };
    await writeState(repo, { ...taken, pendingHandOver: pending });
    if (config.labels.ready.length > 0) {
      await ports.setLabel(repo, issue, config.labels.ready, []);
    }
    await setStatus(context, issue, config.labels.needsHuman, [config.labels.ready]);
    pending = { ...pending, labelled: true };
    await writeState(repo, { ...taken, pendingHandOver: pending });
    labelSeen = await ports.viewIssue(repo, issue).then(
      ({ labels }) => hasLabel(labels, config.labels.needsHuman),
      () => false,
    );
    await ports.commentOnIssue(repo, issue, handOverComment(commentReason));
  } catch (error) {
    throw new HandOverFailed(keptReason, error, pending);
  }
  await writeState(repo, { ...taken, handedOver: true });
  return labelSeen;
}

class HandOverFailed extends Error {
  readonly reason: string;
  readonly pending: PendingHandOver | undefined;

  constructor(reason: string, cause: unknown, pending: PendingHandOver | undefined) {
    super(message(cause), { cause });
    this.reason = reason;
    this.pending = pending;
  }
}

function handOverReason(error: unknown, reason: string): string {
  if (error instanceof HandOverFailed) {
    return error.reason;
  }
  const unsettled = error instanceof UnsettledBase ? error.note : '';
  return `The run failed: ${reason}${unsettled}`;
}

function handOverComment(reason: string): string {
  return fitComment(`${HAND_OVER}\n\n${reason}`, COMMENT_CUT);
}

export async function claimedError(
  context: Context,
  log: Recorder,
  issue: Issue,
  state: IssueState,
  error: unknown,
  started: number,
  earlier?: PendingHandOver,
): Promise<IssueReport> {
  const reason = message(error);
  if (error instanceof UnsettledBase) {
    state.halted = true;
  }
  const preserveWorktree = error instanceof BranchFastForwardError;
  let handedOver = false;
  let labelSeen = false;
  let handOverFailure: unknown;
  try {
    const kept = error instanceof HandOverFailed ? error.pending : earlier;
    labelSeen = await handOver(
      context,
      log,
      issue.number,
      state,
      handOverReason(error, reason),
      kept,
      preserveWorktree,
    );
    handedOver = true;
  } catch (failure) {
    handOverFailure = failure;
    log.event('hand-over.error', { error: message(failure) });
  }
  logIssueError(log, error, started);
  if (!preserveWorktree && openedOwnWorktree(state)) {
    await cleanUp(context, log, issue.number, state.branch);
  }
  return {
    ...issueReport(issue.number, 'error', state, started, reason),
    ...(handedOver ? { handedOver } : {}),
    ...(labelSeen ? { labelSeen } : {}),
    ...githubOutage(handOverFailure),
  };
}
