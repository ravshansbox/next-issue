import { onKill, runStopped } from '../shared/children.mts';
import { escalateAndFinish } from './handover.mts';
import type { Finished, Run } from './job.mts';
import { writeState, writeStateNow } from '../shared/state.mts';

const LIMITS = {
  ciFixes: 'maxCiFixes',
  commitFixes: 'maxCommitFixes',
  reviewRounds: 'maxPreApprovalReviewRounds',
} as const;

type Budget = keyof typeof LIMITS;

export type BudgetUse = { round: number; limit: number };

export function budgetUse(job: Run, budget: Budget): BudgetUse {
  const { state, context } = job;
  if (budget === 'reviewRounds' && state.approvedRound !== undefined) {
    return {
      round: state.reviewRounds - state.approvedRound,
      limit: context.config.maxPostApprovalReviewRounds,
    };
  }
  return { round: state[budget] ?? 0, limit: context.config[LIMITS[budget]] };
}

export async function spendBudget(
  job: Run,
  budget: Budget,
  note: string,
  reason: string,
  beforeHandOver?: () => Promise<string | void>,
): Promise<Finished | undefined> {
  const { context, state } = job;
  const { round, limit } = budgetUse(job, budget);
  if (round >= limit) {
    const after = (await beforeHandOver?.()) ?? '';
    return escalateAndFinish(job, `${note}${after}`, reason);
  }
  state[budget] = (state[budget] ?? 0) + 1;
  await writeState(context.repo, state);
  return undefined;
}

function takeBack(job: Run, budget: Budget): void {
  job.state[budget] = Math.max(0, (job.state[budget] ?? 0) - 1);
}

async function refundBudget(job: Run, budget: Budget): Promise<void> {
  takeBack(job, budget);
  await writeState(job.context.repo, job.state);
}

export async function refundIfCut<T>(
  job: Run,
  budget: Budget,
  body: () => Promise<T>,
  undo?: () => void,
): Promise<T> {
  const { context, state } = job;
  let refunded = false;
  const forget = onKill(() => {
    refunded = true;
    undo?.();
    takeBack(job, budget);
    writeStateNow(context.repo, state);
  });
  try {
    try {
      return await body();
    } finally {
      forget();
    }
  } catch (error) {
    if (runStopped() && !refunded) {
      undo?.();
      await refundBudget(job, budget);
    }
    throw error;
  }
}
