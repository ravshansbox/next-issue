import { parseCommitSubject, parseDone, parseQuestions } from './agent-reply.mts';
import { evenWhenStopped, refuseWhenStopped } from '../shared/children.mts';
import { message } from '../shared/errors.mts';
import { type ChangeNote, commentChange, commitWork } from './fix.mts';
import { editBody } from './editors.mts';
import { escalateAndFinish, finishDone, withdrawnReport } from './handover.mts';
import { numbered, withOpenQuestions } from './issue-format.mts';
import {
  fallbackTitle,
  type Finished,
  holdFiles,
  ROUND_CONTINUE,
  type Round,
  type Run,
  runRole,
  ignoredByAgents,
} from './job.mts';
import { lacksCommittedComment, trackingPlan } from './plan.mts';
import { donePrompt, implementPrompt } from './prompts.mts';
import { qaRedOutput } from './qa.mts';
import { askReviewers, numberedFindings } from './review.mts';
import { planPath, writeState } from '../shared/state.mts';
import { agentHeading } from '../shared/text.mts';
import { blockingFindings, panelSummary, type Verdict } from './verdict.mts';

export async function implement(job: Run): Promise<Round> {
  const { context, issue, log, state, worktree, comments, reply } = job;
  const before = await context.ports.revision(worktree);
  const undoAgent = await holdFiles(job, before);
  const result = await log.step('implement', {}, () =>
    trackingPlan(job, async () => {
      const answer = await runRole(
        job,
        'implementer',
        implementPrompt(
          issue,
          comments,
          reply,
          state.unpostedQuestions,
          state.qaReply,
          context.config.commands.testChanged,
          qaRedOutput(job),
          planPath(context.repo, issue.number),
        ),
      );
      if (parseQuestions(answer.text).length > 0) {
        await job.afterRestore?.();
      }
      return answer;
    }),
  );
  state.implementerReply = result.text;
  delete state.unpostedQuestions;
  const questions = parseQuestions(result.text);
  if (questions.length > 0) {
    return askQuestions(job, undoAgent, questions);
  }
  const subject = parseCommitSubject(result.text, fallbackTitle(issue));
  const note = {
    agent: 'Implementer',
    outcome: 'committed',
    reply: result.text,
    model: result.model,
    thinking: result.thinking,
  };
  if (!(await commitWork(job, before, subject, 'implementer', { note }))) {
    const escalated = await useEarlierCommit(job, note);
    if (escalated !== undefined) {
      return escalated;
    }
  }
  state.phase = 'implemented';
  await writeState(context.repo, state);
  return ROUND_CONTINUE;
}

async function askQuestions(
  job: Run,
  undoAgent: () => Promise<void>,
  questions: string[],
): Promise<Round> {
  const { log, state } = job;
  await evenWhenStopped(undoAgent);
  refuseWhenStopped();
  try {
    await addQuestions(job, questions);
  } catch (error) {
    log.event('questions.body-failed', { error: message(error) });
    state.unpostedQuestions = questions;
  }
  return escalateAndFinish(
    job,
    `The implementer has questions about the issue.\n\n${numbered(questions)}`,
    'questions',
  );
}

async function addQuestions(job: Run, questions: string[]): Promise<void> {
  const { log, state } = job;
  const untrusted = await editBody(job, (body) => withOpenQuestions(body, questions));
  if (untrusted !== undefined) {
    log.event('questions.body-untrusted', { editor: untrusted.editor });
    state.unpostedQuestions = questions;
  }
}

async function useEarlierCommit(job: Run, note: ChangeNote): Promise<Round | undefined> {
  const { context, log, state, worktree } = job;
  const evidence = parseDone(state.implementerReply ?? '');
  const landsQaCommit = evidence !== undefined && state.qaRed !== true;
  const earlier = await context.ports.latestSubject(
    worktree,
    context.base,
    context.config.remote,
    'HEAD',
    landsQaCommit ? undefined : state.qaHead,
  );
  if (earlier === undefined) {
    if (evidence !== undefined) {
      return closeIfDone(job, evidence);
    }
    return escalateAndFinish(
      job,
      noChangeNote(state.implementerReply ?? ''),
      'no implementation commit',
    );
  }
  log.event('implement.earlier', { subject: earlier });
  if (await lacksCommittedComment(job)) {
    await commentChange(job, note);
  }
  state.title = earlier;
  return undefined;
}

const NO_CHANGE = 'The implementer produced no change.';

function noChangeNote(reply: string): string {
  const text = reply.trim();
  if (text === '') {
    return NO_CHANGE;
  }
  return `${NO_CHANGE}\n\n${text}`;
}

async function closeIfDone(job: Run, evidence: string): Promise<Finished> {
  const { context, issue, state, worktree, comments } = job;
  const before = await context.ports.revision(worktree);
  state.reviewing = before;
  await writeState(context.repo, state);
  const ignored = await ignoredByAgents(job);
  const prompt = donePrompt(
    issue,
    comments,
    evidence,
    context.config.commands.testChanged,
    qaRedOutput(job),
    ignored,
    state.qaRed === true,
  );
  const { verdicts } = await askReviewers(job, before, prompt, { alreadyDone: true }, [evidence]);
  delete state.keptReviews;
  const given = verdicts.filter((verdict): verdict is Verdict => verdict !== undefined);
  const disagreement = numberedFindings(
    verdicts.map((verdict) => (verdict === undefined ? [] : blockingFindings(verdict))),
  );
  if (given.length < verdicts.length || disagreement !== '') {
    const findings = [
      given.length < verdicts.length ? 'The reviewer gave no verdict.' : '',
      disagreement === '' ? '' : `The reviewer disagreed:\n\n${disagreement}`,
    ]
      .filter((part) => part !== '')
      .join('\n\n');
    return escalateAndFinish(
      job,
      `The implementer produced no change and said the issue is already done: ${evidence}\n\n${findings}`,
      'already done disputed',
    );
  }
  if ((state.landed ?? []).length === 0) {
    const withdrawn = await withdrawnReport(job);
    if (withdrawn !== undefined) {
      return withdrawn;
    }
  }
  return finishDone(
    job,
    `${agentHeading('Worker', 'already done')}\n\n${evidence}\n\nReview: ${panelSummary(given)}`,
  );
}
