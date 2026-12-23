import type { Config } from '../shared/config.mts';
import { errorMatches, message } from '../shared/errors.mts';
import type { Issue } from '../shared/github.mts';
import type { Context } from './job.mts';
import { recordCommands } from './command-records.mts';
import { hasForeignMachineLabel, hasLabel } from '../shared/labels.mts';
import { listedIssues, waitingIssues } from './skip.mts';
import { type IssueState, readState, savedIssues, writeState } from '../shared/state.mts';
import { blocksLanding, heldOnBase } from './unsettled.mts';

const ISSUE_GONE = /Could not resolve to an issue or pull request|HTTP 404/;

export async function pendingIssues(context: Context): Promise<Issue[]> {
  const { issues } = await pendingIssueBatch(context);
  return issues;
}

export async function pendingIssueBatch(
  context: Context,
  running?: ReadonlySet<number>,
): Promise<{ issues: Issue[]; hitLimit: boolean }> {
  const { repo, config, ports } = context;
  const { issues, hitLimit } = await listedIssues(
    ports,
    repo,
    config.labels,
    config.issueLimit,
    running,
  );
  const listed = new Set(issues.map((issue) => issue.number));
  const handOvers = await waitingIssues(ports, repo, config, running);
  for (const issue of handOvers) {
    if (!listed.has(issue.number)) {
      listed.add(issue.number);
      issues.push(issue);
    }
  }
  const openIssues = [...issues];
  const states = await savedStates(context);
  for (const [number, state] of states) {
    if (listed.has(number)) {
      continue;
    }
    const { open, issue } = await savedIssue(context, number, state);
    const claimed = state === undefined || state === 'broken' ? undefined : state.machineLabel;
    if (issue === undefined || hasForeignMachineLabel(issue.labels, claimed)) {
      continue;
    }
    if (open) {
      openIssues.push(issue);
    }
    issues.push(issue);
  }
  const waiting = waitingForPerson(openIssues, config);
  context.recorder.event('issues', {
    open: openIssues.length,
    ...(waiting.length === 0 ? {} : { waiting }),
  });
  const blocking = blockingIssues(context, states);
  issues.sort(
    (left, right) =>
      Number(blocking.has(right.number)) - Number(blocking.has(left.number)) ||
      left.createdAt.localeCompare(right.createdAt),
  );
  return { issues, hitLimit };
}

function waitingForPerson(openIssues: Issue[], config: Config): number[] {
  const { needsHuman, skip } = config.labels;
  return openIssues
    .filter((issue) => hasLabel(issue.labels, needsHuman) && !hasLabel(issue.labels, skip))
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
    .map((issue) => issue.number);
}

type SavedState = IssueState | 'broken' | undefined;

async function savedStates(context: Context): Promise<Map<number, SavedState>> {
  const { repo } = context;
  const states = new Map<number, SavedState>();
  for (const number of await savedIssues(repo)) {
    const log = context.recorder.scope({ issue: number });
    states.set(
      number,
      await recordCommands(log, () =>
        readState(repo, number).catch((error: unknown) => {
          log.event('state.unreadable', { error: message(error) });
          return 'broken' as const;
        }),
      ),
    );
  }
  return states;
}

function blockingIssues(context: Context, states: Map<number, SavedState>): Set<number> {
  const blocking = new Set<number>();
  for (const [number, state] of states) {
    if (state !== undefined && state !== 'broken' && blocksLanding(state, context.base)) {
      blocking.add(number);
    }
  }
  return blocking;
}

async function savedIssue(
  context: Context,
  number: number,
  saved: SavedState,
): Promise<{ open: boolean; issue?: Issue }> {
  const { repo, ports } = context;
  if (saved === undefined) {
    return { open: false };
  }
  const log = context.recorder.scope({ issue: number });
  return recordCommands(log, async () => {
    try {
      const { open, ...issue } = await ports.viewIssue(repo, number);
      if (saved === 'broken' || open) {
        return { open, issue };
      }
      return { open, issue: { ...issue, closed: true } };
    } catch (error) {
      log.event('issue.unreadable', { error: message(error) });
      if (saved !== 'broken' && errorMatches(error, ISSUE_GONE)) {
        await releaseGone(context, saved);
      }
      return { open: false };
    }
  });
}

async function releaseGone(context: Context, saved: IssueState): Promise<void> {
  if (!blocksLanding(saved, context.base)) {
    return;
  }
  delete saved.halted;
  await writeState(context.repo, saved);
  context.recorder
    .scope({ issue: saved.issue })
    .event('land.released', { held: heldOnBase(saved, context.base), reason: 'issue not found' });
}
