import { createHash } from 'node:crypto';
import { type AgentResult, passesWithTime } from './agents.mts';
import { evenWhenStopped, refuseWhenStopped, runStopped } from '../shared/children.mts';
import { budgetUse, refundIfCut, spendBudget } from './budget.mts';
import { remoteRef } from '../shared/git.mts';
import { message } from '../shared/errors.mts';
import { fixRound, type Unfixed } from './fix.mts';
import { escalateAndFinish } from './handover.mts';
import { withoutPlan } from './issue-format.mts';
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
import {
  capDiff,
  history,
  judgementBlock,
  panelBlock,
  reviewPrompt,
  type CutDiff,
} from './prompts.mts';
import { qaRedOutput } from './qa.mts';
import { writeState } from '../shared/state.mts';
import { agentHeading, paragraphs } from '../shared/text.mts';
import {
  blockingFindings,
  type Finding,
  formatFindings,
  formatVerdict,
  openFindings,
  panelSummary,
  parseVerdict,
  type Participants,
  type Verdict,
} from './verdict.mts';

export async function reviewRound(job: Run): Promise<Round> {
  const { context, issue, state } = job;
  const { repo, config } = context;
  const exhausted = await spendBudget(
    job,
    'reviewRounds',
    `The limit of ${config.maxReviewRounds} review rounds was reached.`,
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
    const { head, verdicts, participants } = reviewed;
    delete state.keptReviews;
    const { round, limit } = budgetUse(job, 'reviewRounds');
    const findings = verdicts.flatMap((verdict) => openFindings(verdict, round >= limit));
    recordVerdict(job, verdicts, findings);
    const body = formatVerdict(verdicts, findings, participants);
    await commentOrLog(job, body.split('\n', 1)[0]!, () => body);
    return { head, open: findings };
  });
  if (review === undefined) {
    return escalateAndFinish(job, 'The reviewer gave no verdict.', 'no verdict');
  }

  const { head, open } = review;
  if (open.length === 0) {
    state.phase = 'approved';
    state.approvedHead = head;
    await writeState(repo, state);
    return landApproved(job);
  }
  return changesRequestedRound(job, open, earlier);
}

async function changesRequestedRound(job: Run, open: Finding[], earlier: string[]): Promise<Round> {
  const { state } = job;
  const findings = formatFindings(open);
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
): Promise<{ head: string; verdicts: Verdict[]; participants: Participants } | undefined> {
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
  const models = roleModels(config, 'reviewer');
  const reviewers = models.length > 1 ? models.slice(0, -1) : models;
  const panel = reviewers.length > 1;
  type Answers = { verdicts: Verdict[]; agents: Participants['reviewers'] };
  const inputs = createHash('sha256')
    .update(
      JSON.stringify([
        before,
        issue.title,
        withoutPlan(issue.body),
        comments,
        config.models.reviewer ?? null,
      ]),
    )
    .digest('hex');
  const kept = state.keptReviews?.inputs === inputs ? state.keptReviews : { inputs, replies: {} };
  state.keptReviews = kept;
  const ask = async (
    calls: Array<{ key: string; prompt: string; model: string | undefined }>,
    stepFields: typeof fields & { cycle?: number; judge?: true },
  ): Promise<Answers | undefined> => {
    const missing = calls.filter((call) => kept.replies[call.key] === undefined);
    const fresh = new Map<string, AgentResult>();
    if (missing.length > 0) {
      state.reviewing = before;
      await writeState(context.repo, state);
      const requests = missing.map(({ key, prompt, model }) => ({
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
        log.step('review', stepFields, async () => {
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
    const reviews = calls.map((call) => fresh.get(call.key) ?? kept.replies[call.key]!);
    const verdicts = reviews.flatMap((review) => (review && parseVerdict(review.text)) ?? []);
    return verdicts.length === reviews.length ? { verdicts, agents: reviews } : undefined;
  };
  const cycle = (number: number, first?: Verdict[]): Promise<Answers | undefined> =>
    ask(
      reviewers.map((model, index) => ({
        key: `${number}:${index + 1}`,
        model,
        prompt: panel
          ? paragraphs([prompt, panelBlock(index + 1, reviewers.length, first)])
          : prompt,
      })),
      panel ? { ...fields, cycle: number } : fields,
    );
  let answers = await cycle(1);
  if (panel && hasFindings(answers?.verdicts)) {
    refuseWhenStopped();
    answers = await cycle(2, answers!.verdicts);
  }
  if (answers === undefined) {
    return undefined;
  }
  let { verdicts } = answers;
  const participants: Participants = { reviewers: answers.agents };
  if (models.length > 1 && hasFindings(verdicts)) {
    refuseWhenStopped();
    const judged = await ask(
      [
        {
          key: 'judge',
          model: models.at(-1),
          prompt: paragraphs([prompt, judgementBlock(verdicts)]),
        },
      ],
      { ...fields, judge: true },
    );
    if (judged === undefined) {
      return undefined;
    }
    verdicts = judged.verdicts;
    participants.judge = judged.agents[0];
  }
  return { head: before, verdicts, participants };
}

function hasFindings(verdicts: Verdict[] | undefined): boolean {
  return verdicts?.some((verdict) => verdict.findings.length > 0) === true;
}

export async function undoingReview<T>(
  job: Run,
  before: string,
  review: () => Promise<T>,
): Promise<T> {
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
