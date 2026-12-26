import { runStopped } from '../shared/children.mts';
import { rebase } from './conflict.mts';
import { checkGate, escalateError } from './gate.mts';
import { PUSH_TRIES } from './git-land.mts';
import { updateLocalBase } from './local-base.mts';
import { localChecks } from './local-checks.mts';
import {
  dropClosed,
  escalateAndFinish,
  finishDone,
  jobReport,
  landedNote,
  stop,
} from './handover.mts';
import { AgentChangedHead, type Finished, ROUND_CONTINUE, type Round, type Run } from './job.mts';
import { oneAtATime } from '../shared/lock.mts';
import { readState, savedIssues, writeState } from '../shared/state.mts';
import { hasLabel } from '../shared/labels.mts';
import { message } from '../shared/errors.mts';
import { outputBlock } from '../shared/text.mts';
import { beforeBaseSettled, blocksLanding, HALT_NOTE, releaseSettled } from './unsettled.mts';

const GIT_ERROR_CHARS = 1000;

export function landApproved(job: Run): Promise<Round> {
  return landing(job, async () => {
    const { context, state, worktree } = job;
    if ((await context.ports.revision(worktree)) === state.approvedHead) {
      return landLoop(job);
    }
    state.phase = 'review';
    state.approvedHead = undefined;
    await writeState(context.repo, state);
    return ROUND_CONTINUE;
  });
}

export function resumeLanding(job: Run, sha: string): Promise<Round> {
  return inLandingLock(job, async () => {
    const { state, context } = job;
    if (
      !state.checkLandedFirst &&
      (await beforeBaseSettled(state, context.base, () => holdsUnlandedFix(job, sha)))
    ) {
      return unblocked(job, () => {
        job.checksFailed = true;
        job.repairing = true;
        return landLoop(job);
      });
    }
    const gate = await checkGate(job, sha);
    if (gate.done) {
      return gate;
    }
    if (gate.fixed) {
      delete state.checkLandedFirst;
      await writeState(context.repo, state);
      return unblocked(job, () => landLoop(job));
    }
    if (
      state.checkLandedFirst &&
      (await beforeBaseSettled(state, context.base, () => holdsUnlandedFix(job, sha)))
    ) {
      state.landed = undefined;
      return unblocked(job, () => landLoop(job));
    }
    return finishDone(job, landedNote(job));
  });
}

async function holdsUnlandedFix(job: Run, sha: string): Promise<boolean> {
  const { context, worktree } = job;
  const { ports, config, base } = context;
  if ((await ports.revision(worktree)) === sha) {
    return false;
  }
  return !(await ports.isLanded(worktree, base, config.remote));
}

function landing(job: Run, work: () => Promise<Round>): Promise<Round> {
  return inLandingLock(job, () => unblocked(job, work));
}

function inLandingLock(job: Run, work: () => Promise<Round>): Promise<Round> {
  job.slot?.free();
  return oneAtATime(`${job.context.repo.root}#land`, async () => {
    if (job.context.halted) {
      return holdBack(job, 'run halted');
    }
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof AgentChangedHead) || runStopped()) {
        throw error;
      }
      return escalateAndFinish(job, error.message, 'agent changed HEAD', true);
    }
  });
}

async function unblocked(job: Run, work: () => Promise<Round>): Promise<Round> {
  const { log } = job;
  const unchecked = await uncheckedIssues(job);
  if (unchecked.length === 0) {
    return work();
  }
  log.event('land.blocked', { issues: unchecked });
  const held = await holdBack(job, 'base unchecked');
  return { ...held, report: { ...held.report, halt: true } };
}

async function holdBack(job: Run, reason: string): Promise<Finished> {
  job.state.phase = 'approved';
  await writeState(job.context.repo, job.state);
  return { done: true, report: stop(job, reason) };
}

async function uncheckedIssues(job: Run): Promise<number[]> {
  const { repo, base } = job.context;
  const unchecked: number[] = [];
  for (const issue of await savedIssues(repo)) {
    if (issue === job.issue.number) {
      continue;
    }
    const state = await readState(repo, issue).catch((error: unknown) => {
      job.log.scope({ issue }).event('state.unreadable', { error: message(error) });
      return 'unreadable' as const;
    });
    if (state === 'unreadable' || (state !== undefined && blocksLanding(state, base))) {
      unchecked.push(issue);
    }
  }
  return unchecked.sort((left, right) => left - right);
}

async function landLoop(job: Run): Promise<Round> {
  for (;;) {
    const pushed = await pushChange(job).catch(async (error: unknown) => {
      if (!job.repairing || runStopped()) {
        throw error;
      }
      job.repairing = false;
      return escalateError(
        job,
        error,
        `The landing of the fix for the checks on ${job.context.base} failed`,
        'fix landing error',
      );
    });
    if (typeof pushed !== 'string') {
      return pushed;
    }
    const gate = await checkGate(job, pushed);
    if (gate.done) {
      return gate;
    }
    if (!gate.fixed) {
      return finishDone(job, landedNote(job));
    }
  }
}

async function pushChange(job: Run): Promise<Round | string> {
  const { context, log, state, worktree } = job;
  const { repo, config, ports, base } = context;
  const approved = state.phase === 'approved';
  for (let attempt = 1; ;) {
    const rebased = await rebase(job);
    if (rebased !== undefined) {
      return rebased;
    }
    const checked = await localChecks(job);
    if (checked === false) {
      continue;
    }
    if (checked !== true) {
      return checked;
    }
    if (approved && state.phase === 'review') {
      return ROUND_CONTINUE;
    }
    if ((state.landed ?? []).length === 0) {
      const withdrawn = await withdrawnReport(job);
      if (withdrawn !== undefined) {
        return withdrawn;
      }
    }
    const sha = await ports.revision(worktree);
    releaseSettled(state);
    const halted = state.halted;
    delete state.checkLandedFirst;
    state.pushing = sha;
    state.halted = true;
    await writeState(repo, state);
    let failure = '';
    const pushed = await log.step('land', { base, sha }, async () => {
      const push = await ports.pushToBase(worktree, config.remote, base);
      if (push.pushed) {
        return true;
      }
      failure = push.error;
      return ports.isOnBase(worktree, base, config.remote, sha).catch((error: unknown) => {
        if (runStopped()) {
          throw error;
        }
        return undefined;
      });
    });
    if (pushed === undefined) {
      job.mainBroken = true;
      return escalateAndFinish(
        job,
        `The push to ${base} failed and the check of ${base} failed too, so the harness cannot tell whether the commit landed. ${HALT_NOTE}`,
        'push unknown',
      );
    }
    state.pushing = undefined;
    if (pushed) {
      state.landed = [...(state.landed ?? []), sha];
    } else if (halted !== true) {
      delete state.halted;
    }
    await writeState(repo, state);
    if (pushed) {
      job.repairing = false;
      await updateLocalBase(job);
      return sha;
    }
    if (!(await ports.baseMoved(worktree, base, config.remote))) {
      return escalateAndFinish(
        job,
        `The push to ${base} failed, and ${base} did not move, so the harness did not try again.${gitError('The error of git:', failure)}`,
        'push failed',
      );
    }
    attempt += 1;
    if (attempt > PUSH_TRIES) {
      return escalateAndFinish(
        job,
        `The push to ${base} failed ${PUSH_TRIES} times.${gitError('The last error of git:', failure)}`,
        'push failed',
      );
    }
  }
}

async function withdrawnReport(job: Run): Promise<Finished | undefined> {
  const { context, issue, log, state } = job;
  const { repo, config, ports } = context;
  const fresh = await ports.viewIssue(repo, issue.number);
  if (!fresh.open) {
    return { done: true, report: await dropClosed(context, log, issue, state) };
  }
  if (!hasLabel(fresh.labels, config.labels.skip)) {
    return undefined;
  }
  log.event('issue.skip', { title: issue.title, reason: 'stop-label' });
  return { done: true, report: jobReport(job, 'skipped') };
}

function gitError(label: string, failure: string): string {
  const block = outputBlock(failure, GIT_ERROR_CHARS);
  return block === '' ? '' : ` ${label}${block}`;
}
