import { createHash } from 'node:crypto';
import { type AgentResult, passesWithTime, selectModel } from './agents.mts';
import { evenWhenStopped, runStopped } from '../shared/children.mts';
import { budgetUse, refundIfCut, spendBudget } from './budget.mts';
import { remoteRef } from '../shared/git.mts';
import { message } from '../shared/errors.mts';
import { fixRound, type Unfixed } from './fix.mts';
import { escalateAndFinish } from './handover.mts';
import {
  AgentChangedHead,
  commentOrLog,
  ROUND_CONTINUE,
  ignoredByAgents,
  type Round,
  type Run,
  roleModels,
  runAgents,
  setNativeStatus,
  setStatus,
} from './job.mts';
import { landApproved } from './land.mts';
import { capDiff, history, reviewPrompt, type CutDiff } from './prompts.mts';
import { qaRedOutput } from './qa.mts';
import { writeState } from '../shared/state.mts';
import { agentHeading, type Participant } from '../shared/text.mts';
import {
  blockingFindings,
  type Finding,
  formatFindings,
  formatVerdict,
  openFindings,
  panelSummary,
  parseVerdict,
  type Verdict,
} from './verdict.mts';

export async function reviewRound(job: Run): Promise<Round> {
  const { context, issue, state } = job;
  const { repo, config } = context;
  const approval = state.approvedRound === undefined ? 'before' : 'after';
  const exhausted = await spendBudget(
    job,
    'reviewRounds',
    `The limit of ${budgetUse(job, 'reviewRounds').limit} review rounds ${approval} approval was reached.`,
    'review budget',
  );
  if (exhausted) {
    return exhausted;
  }

  const earlier = history(state.reviewLog);
  const review = await refundIfCut(job, 'reviewRounds', async () => {
    await setStatus(context, issue.number, config.labels.inReview);
    await setNativeStatus(context, job.log, issue.number, 'In review');
    const reviewed = await runReviewers(job, earlier);
    if (reviewed === undefined) {
      return undefined;
    }
    const { head, verdicts, reviewers } = reviewed;
    delete state.keptReviews;
    const { round, limit } = budgetUse(job, 'reviewRounds');
    const byReviewer = verdicts.map((verdict) => openFindings(verdict, round >= limit));
    const open = byReviewer.flat();
    recordVerdict(job, verdicts, open);
    const body = formatVerdict(verdicts, open, reviewers);
    await commentOrLog(job, body.split('\n', 1)[0]!, () => body);
    return { head, findings: numberedFindings(byReviewer) };
  });
  if (review === undefined) {
    return escalateAndFinish(job, 'The reviewer gave no verdict.', 'no verdict');
  }

  const { head, findings } = review;
  if (findings === '') {
    state.phase = 'approved';
    state.approvedHead = head;
    state.approvedRound = state.reviewRounds;
    await writeState(repo, state);
    return landApproved(job);
  }
  return changesRequestedRound(job, findings, earlier);
}

export function numberedFindings(byReviewer: Finding[][]): string {
  return byReviewer
    .map((findings, index) =>
      formatFindings(findings, byReviewer.length > 1 ? index + 1 : undefined),
    )
    .filter((lines) => lines !== '')
    .join('\n');
}

async function changesRequestedRound(
  job: Run,
  findings: string,
  earlier: string[],
): Promise<Round> {
  const { state } = job;
  state.reviewLog.push({ round: state.reviewRounds, findings });
  await writeState(job.context.repo, state);

  const fix = await refundIfCut(
    job,
    'reviewRounds',
    () => fixRound(job, 'The reviewer requested changes.', findings, earlier, 'review'),
    () => {
      state.reviewLog.pop();
    },
  );
  if (!fix.committed) {
    return unfixedRound(job, fix);
  }
  return ROUND_CONTINUE;
}

function recordVerdict(job: Run, verdicts: Verdict[], open: Finding[]): void {
  const blocking = verdicts.flatMap(blockingFindings);
  const findings = verdicts.flatMap((verdict) => verdict.findings);
  job.log.event('verdict', {
    round: job.state.reviewRounds,
    blocking: blocking.length,
    minor: findings.length - blocking.length,
    open: open.length,
    summary: panelSummary(verdicts),
  });
}

async function runReviewers(
  job: Run,
  earlier: string[],
): Promise<{ head: string; verdicts: Verdict[]; reviewers: Participant[] } | undefined> {
  const { context, issue, log, state, worktree, comments } = job;
  const { config, ports } = context;
  const before = await ports.revision(worktree);
  state.reviewing = before;
  await writeState(context.repo, state);
  if (await ports.discardChanges(worktree, before, job.branch)) {
    log.event('review.clean', { round: state.reviewRounds });
  }
  const full = await ports.diff(worktree, context.base, config.remote);
  const patch = capDiff(full, config.diffMaxChars);
  const cut = full.length > config.diffMaxChars;
  const cutDiff: CutDiff | undefined = cut
    ? {
        files: await ports.diffFiles(worktree, context.base, config.remote),
        command: `git diff --no-ext-diff --ignore-submodules=none --submodule=short ${remoteRef(config.remote, context.base)}...HEAD`,
      }
    : undefined;
  const ignored = await ignoredByAgents(job);
  const fields = {
    ...budgetUse(job, 'reviewRounds'),
    diffChars: full.length,
    cut,
  };
  const prompt = reviewPrompt(
    issue,
    comments,
    patch,
    earlier,
    state.fixerReply === undefined ? 'implementer' : 'fixer',
    state.fixerReply ?? state.implementerReply,
    state.qaReply,
    config.commands.testChanged,
    cutDiff,
    qaRedOutput(job),
    ignored,
  );
  const { verdicts, reviewers } = await askReviewers(job, before, prompt, fields);
  return verdicts.every((verdict) => verdict !== undefined)
    ? { head: before, verdicts, reviewers }
    : undefined;
}

export async function askReviewers(
  job: Run,
  before: string,
  prompt: string,
  fields: Record<string, unknown>,
  claim: string[] = [],
): Promise<{
  verdicts: Array<Verdict | undefined>;
  reviewers: Array<Participant & { text: string }>;
}> {
  const { context, issue, log, state, worktree, comments } = job;
  const { config, ports } = context;
  const models = roleModels(config, 'reviewer');
  const panel = models.map((model) => {
    try {
      return selectModel(job.cli, model);
    } catch {
      return model;
    }
  });
  const inputs = createHash('sha256')
    .update(JSON.stringify([before, issue.title, issue.body, comments, panel, ...claim]))
    .digest('hex');
  const kept = state.keptReviews?.inputs === inputs ? state.keptReviews : { inputs, replies: {} };
  state.keptReviews = kept;
  const calls = models.map((model, index) => ({ key: String(index + 1), model }));
  const missing = calls.filter((call) => kept.replies[call.key] === undefined);
  const fresh = new Map<string, AgentResult>();
  if (missing.length > 0) {
    const requests = missing.map(({ key, model }) => ({
      prompt,
      model,
      finished: (reply: AgentResult) => {
        fresh.set(key, reply);
        if (parseVerdict(reply.text) !== undefined) {
          const { text, model, thinking } = reply;
          kept.replies[key] = { text, model, thinking };
        }
      },
    }));
    await undoingReview(job, before, () =>
      log.step('review', fields, async () => {
        try {
          return await runAgents(job, 'reviewer', requests);
        } catch (error) {
          if ((await evenWhenStopped(() => ports.revision(worktree))) !== before) {
            delete state.keptReviews;
          }
          throw error;
        } finally {
          await writeState(context.repo, state);
        }
      }),
    );
  }
  const reviewers = calls.map((call) => fresh.get(call.key) ?? kept.replies[call.key]!);
  return { verdicts: reviewers.map((review) => parseVerdict(review.text)), reviewers };
}

async function undoingReview<T>(job: Run, before: string, review: () => Promise<T>): Promise<T> {
  let result: T;
  try {
    result = await review();
  } catch (error) {
    if (!(error instanceof AgentChangedHead) && (!runStopped() || passesWithTime(error))) {
      await evenWhenStopped(() => undoReview(job, before)).catch((cleanup: unknown) => {
        job.log.event('review.discard.error', { error: message(cleanup) });
      });
    }
    throw error;
  }
  if (!runStopped()) {
    await undoReview(job, before);
  }
  return result;
}

export async function settleReview(job: Run): Promise<void> {
  const { state } = job;
  if (state.reviewing === undefined) {
    return;
  }
  if (job.handedOver) {
    await refuseUnlessPutBack(job, state.reviewing, 'the edits of its interrupted review');
  }
  await undoReview(job, state.reviewing);
}

export async function refuseUnlessPutBack(job: Run, target: string, left: string): Promise<void> {
  const head = await job.context.ports.revision(job.worktree);
  if (head !== target) {
    throw new Error(
      `The branch ${job.branch} still holds ${left}, which the harness cannot tell from the work of a person, so it did not resume the change. Put the branch back at ${target} and answer the hand-over again.`,
    );
  }
}

async function undoReview(job: Run, before: string): Promise<void> {
  const { context, log, state, worktree } = job;
  if (
    await context.ports.discardChanges(worktree, before, job.branch, {
      discardSubmoduleEdits: true,
    })
  ) {
    log.event('review.discard', { round: state.reviewRounds });
  }
  state.reviewing = undefined;
  await writeState(context.repo, state);
}

async function unfixedRound(job: Run, fix: Unfixed): Promise<Round> {
  const { context, state } = job;
  const note = fix.unrelated ?? fix.resolved;
  if (note === undefined) {
    return escalateAndFinish(
      job,
      'The fixer added no commit for the review findings.',
      'no fix commit',
    );
  }
  if (fix.stray === true) {
    return escalateAndFinish(
      job,
      `The fixer ${fix.unrelated === undefined ? 'settled' : 'disputed'} the findings: ${note}`,
      'dispute with changes',
    );
  }
  const round = state.reviewLog.at(-1)!;
  if (fix.unrelated === undefined) {
    round.settled = note;
  } else {
    round.dispute = note;
  }
  await writeState(context.repo, state);
  const heading = agentHeading(
    'Fixer',
    fix.unrelated === undefined ? 'settled with no change' : 'no change',
    { model: fix.model, thinking: fix.thinking },
  );
  await commentOrLog(job, heading, () => `${heading}\n\n${note}`);
  return ROUND_CONTINUE;
}
