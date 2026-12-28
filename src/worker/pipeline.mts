import { untrustedEditors } from './editors.mts';
import { enterReview, settleRevertBeforeRefresh, settleSquash } from './enter-review.mts';
import type { Cli } from '../shared/config.mts';
import { elapsedMs } from '../shared/durations.mts';
import { branchName } from '../shared/git.mts';
import type { Issue } from '../shared/github.mts';
import { issueFailure, runStopped, withIssueScope } from '../shared/children.mts';
import {
  claimedError,
  dropClosed,
  escalateAndFinish,
  finishClosing,
  putBackBeforeHandOver,
  stop,
  stopNow,
} from './handover.mts';
import { handOverReply } from './hand-over-comments.mts';
import { implement } from './implement.mts';
import {
  AgentChangedHead,
  claimedByDefault,
  type Context,
  recordIgnored,
  type Run,
} from './job.mts';
import type { IssueResult } from './loop.mts';
import { recordCommands } from './command-records.mts';
import type { Recorder } from './observe.mts';
import { openJob } from './open-job.mts';
import { prepareQa, verifyImplementer } from './qa.mts';
import { reviewRound, settleReview } from './review.mts';
import { closedReport, silentSkip, skipReport, unclaimedError } from './skip.mts';
import { hasForeignMachineLabel, hasLabel } from '../shared/labels.mts';
import {
  type IssueState,
  type PendingHandOver,
  dropState,
  newState,
  readState,
  resetState,
  writeState,
} from '../shared/state.mts';
import type { IssueReport } from '../shared/summary.mts';
import { beforeBaseSettled, UnsettledBase } from './unsettled.mts';
import type { Slot } from './slots.mts';
import { BranchFastForwardError } from '../shared/worktree.mts';
import { setUp } from './worktree-setup.mts';
import { refreshBase } from './base-refresh.mts';

export function processIssue(context: Context, issue: Issue, slot?: Slot): Promise<IssueResult> {
  return withIssueScope(() => {
    const log = context.recorder.scope({ issue: issue.number });
    return recordCommands(log, () => processInScope(context, issue, slot, log));
  });
}

async function processInScope(
  context: Context,
  issue: Issue,
  slot: Slot | undefined,
  log: Recorder,
): Promise<IssueResult> {
  const { repo } = context;
  const started = Date.now();
  let saved: IssueState | undefined;
  try {
    saved = await readState(repo, issue.number);
  } catch (error) {
    if (hasForeignMachineLabel(issue.labels)) {
      return silentSkip(issue);
    }
    return unclaimedError(log, issue, error, started);
  }
  if (hasForeignMachineLabel(issue.labels, saved?.machineLabel)) {
    return silentSkip(issue);
  }
  const handedOver = await wasHandedOver(context, issue, saved);
  const closing = saved?.closing === true && !handedOver;
  if (issue.closed === true && !closing) {
    return dropClosed(context, log, issue, saved);
  }
  const skip =
    (closing ? undefined : await skipReport(context, log, issue, saved, started)) ??
    (await closedReport(context, log, issue, saved, started, closing));
  if (skip !== undefined) {
    return skip;
  }
  const cli = context.claimCli();
  const cliDefaulted = claimedByDefault(context, cli);
  log.event('issue.start', { title: issue.title, createdAt: issue.createdAt });

  const state = startState(issue, saved, handedOver);

  let report: IssueResult | undefined;
  try {
    report = closing
      ? await finishClosing(context, issue, cli, log, state, started)
      : await work(
          context,
          issue,
          cli,
          cliDefaulted,
          log,
          state,
          state.fresh === true,
          handedOver,
          saved?.pendingHandOver,
          slot,
        );
    if (report === undefined) {
      await (saved === undefined ? dropState(repo, issue.number) : writeState(repo, saved));
      log.event('issue.skip', { title: issue.title, reason: 'other-machine' });
      log.event('issue.end', { outcome: 'skipped', ms: elapsedMs(started) });
      return silentSkip(issue);
    }
  } catch (error) {
    if (!runStopped()) {
      if (!handedOver && !(error instanceof BranchFastForwardError)) {
        await putBackBeforeHandOver(context, log, issue, state);
      }
      const pending = saved?.pendingHandOver;
      const failed = await claimedError(context, log, issue, state, error, started, pending);
      return haltOnBrokenSetup(context, failed);
    }
    report = stopNow(log, issue, state, started, issueFailure()?.message);
  }
  log.event('issue.end', { outcome: report.outcome, reason: report.reason, ms: report.ms });
  const failure = issueFailure();
  if (failure !== undefined) {
    throw failure;
  }
  return haltOnBrokenSetup(context, report);
}

function haltOnBrokenSetup(context: Context, report: IssueResult): IssueResult {
  return context.setupBroken === true ? { ...report, halt: true } : report;
}

async function wasHandedOver(
  context: Context,
  issue: Issue,
  saved: IssueState | undefined,
): Promise<boolean> {
  if (saved?.handedOver === true) {
    return true;
  }
  const pending = saved?.pendingHandOver;
  if (pending === undefined) {
    return false;
  }
  if (
    pending.preserveWorktree === true ||
    pending.labelled === true ||
    hasLabel(issue.labels, context.config.labels.needsHuman)
  ) {
    return true;
  }
  if (pending.since !== undefined) {
    return false;
  }
  try {
    return (await handOverReply(context, issue.number, pending)).length > 0;
  } catch {
    return false;
  }
}

function startState(issue: Issue, saved: IssueState | undefined, handedOver: boolean): IssueState {
  if (saved === undefined) {
    return { ...newState(issue.number, branchName(issue.number)), fresh: true };
  }
  return handedOver ? resetState(saved) : { ...saved };
}

async function work(
  context: Context,
  issue: Issue,
  cli: Cli,
  cliDefaulted: boolean,
  log: Recorder,
  state: IssueState,
  start: boolean,
  handedOver: boolean,
  pending: PendingHandOver | undefined,
  slot: Slot | undefined,
): Promise<IssueReport | undefined> {
  const prepared = await beforeBaseSettled(state, context.base, async () => {
    const claimed = await openJob(context, issue, cli, log, state, start, handedOver, pending);
    if (claimed === undefined) {
      return undefined;
    }
    const opened = { ...claimed, cliDefaulted, slot };
    await recordIgnored(opened);
    await settleReview(opened);
    await settleSquash(opened);
    return { job: opened, setup: await setUp(opened) };
  });
  if (prepared === undefined) {
    return undefined;
  }
  const { job, setup } = prepared;
  if (setup.done) {
    return setup.report;
  }
  const untrusted = await beforeBaseSettled(state, context.base, () => untrustedEditors(job));
  if (untrusted !== undefined) {
    return untrusted.report;
  }
  const reverted = await settleRevertBeforeRefresh(job);
  if (reverted !== undefined) {
    return reverted.report;
  }
  try {
    const refreshed = await beforeBaseSettled(state, context.base, () => refreshBase(job));
    if (refreshed !== undefined) {
      return refreshed.report;
    }
    if (state.phase === 'claimed') {
      const prepared = await prepareQa(job);
      if (prepared !== undefined) {
        return prepared.report;
      }
      const implemented = await implement(job);
      if (implemented.done) {
        return implemented.report;
      }
    }
    if (state.phase === 'implemented') {
      const verified = await verifyImplementer(job);
      if (verified !== undefined) {
        return verified.report;
      }
    }
    if (context.stopAfterRound()) {
      return stop(job);
    }

    const reviewing = await enterReview(job);
    if (reviewing.done) {
      return reviewing.report;
    }

    return await reviewLoop(job);
  } catch (error) {
    if (runStopped()) {
      throw error;
    }
    const changedHead = agentChangedHead(error);
    if (changedHead === undefined) {
      throw error;
    }
    if (error instanceof UnsettledBase) {
      job.mainBroken = true;
      job.state.halted = true;
    }
    const note = `${changedHead.message}${error instanceof UnsettledBase ? error.note : ''}`;
    return (await escalateAndFinish(job, note, 'agent changed HEAD', true)).report;
  }
}

function agentChangedHead(error: unknown): AgentChangedHead | undefined {
  if (error instanceof AgentChangedHead) {
    return error;
  }
  if (error instanceof UnsettledBase && error.cause instanceof AgentChangedHead) {
    return error.cause;
  }
  return undefined;
}

async function reviewLoop(job: Run): Promise<IssueReport> {
  for (;;) {
    if (job.context.stopAfterRound()) {
      return stop(job);
    }
    const round = await reviewRound(job);
    if (round.done) {
      return round.report;
    }
  }
}
