import type { Config } from '../shared/config.mts';
import { errorMatches, message } from '../shared/errors.mts';
import { type Issue, NO_ISSUE } from '../shared/github.mts';
import { type Queue, QUEUE_SHOWN, type QueuedIssue } from '../shared/protocol.mts';
import type { Context } from './job.mts';
import { recordCommands } from './command-records.mts';
import { hasForeignMachineLabel, hasLabel } from '../shared/labels.mts';
import { listedIssues, savedSkipReason, waitingIssues } from './skip.mts';
import { type IssueState, readState, savedIssues, writeState } from '../shared/state.mts';
import { blocksLanding, heldOnBase } from './unsettled.mts';

const ISSUE_GONE = new RegExp(`${NO_ISSUE.source}|HTTP 404`);

export async function pendingIssues(context: Context): Promise<Issue[]> {
  const { issues } = await pendingIssueBatch(context);
  return issues;
}

export async function pendingIssueBatch(
  context: Context,
  running?: ReadonlySet<number>,
): Promise<{ issues: Issue[]; hitLimit: boolean; unsettled: number[]; waiting: number[] }> {
  const { repo, config, ports } = context;
  const found = await listedIssues(ports, repo, config.labels, config.issueLimit, running);
  const { issues, hitLimit } = found;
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
  const resumable = resumableIssues(context, found, openIssues, states, running);
  context.recorder.event('issues', {
    open: openIssues.length,
    ...(waiting.length === 0 ? {} : { waiting }),
  });
  recordQueue(context, found, resumable, new Set([...states.keys(), ...(running ?? [])]));
  const blocking = blockingIssues(context, states);
  issues.sort(
    (left, right) =>
      Number(blocking.has(right.number)) - Number(blocking.has(left.number)) ||
      left.createdAt.localeCompare(right.createdAt),
  );
  const unsettled = [...states]
    .filter(([number, state]) => state === 'broken' || blocking.has(number))
    .map(([number]) => number);
  return { issues, hitLimit, unsettled, waiting };
}

function recordQueue(
  context: Context,
  found: Awaited<ReturnType<typeof listedIssues>>,
  resumable: ReturnType<typeof resumableIssues>,
  hidden: ReadonlySet<number>,
): void {
  const unblocked = new Set(found.unblocked.map((issue) => issue.number));
  const queue = (issues: Issue[], hitLimit: boolean): Queue => ({
    issues: issues
      .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt))
      .map((issue) => ({ issue: issue.number })),
    hitLimit,
  });
  const unsaved = (issues: Issue[]) => issues.filter((issue) => !hidden.has(issue.number));
  const blocked = queue(
    unsaved(found.blocked.filter((issue) => !unblocked.has(issue.number))),
    found.blockedHitLimit,
  );
  context.recorder.record('queue', {
    ready: queue(resumable.issues, false),
    unchecked: resumable.unchecked,
    pending: queue(unsaved(found.unblocked), found.unblockedHitLimit),
    blocked,
  });
  void recordBlockers(context, blocked.issues.slice(0, QUEUE_SHOWN));
  void recordResumable(context, resumable.unchecked);
}

function resumableIssues(
  context: Context,
  found: Awaited<ReturnType<typeof listedIssues>>,
  openIssues: Issue[],
  states: Map<number, SavedState>,
  running?: ReadonlySet<number>,
): { issues: Issue[]; unchecked: number[] } {
  const unblocked = new Set(found.unblocked.map((issue) => issue.number));
  const blocked = new Set(found.blocked.map((issue) => issue.number));
  const issues = openIssues.filter((issue) => {
    const { number } = issue;
    const state = states.get(number);
    return (
      state !== undefined &&
      state !== 'broken' &&
      running?.has(number) !== true &&
      !hasForeignMachineLabel(issue.labels, state.machineLabel) &&
      savedSkipReason(issue, context.config, state, false) === undefined &&
      (unblocked.has(number) || !blocked.has(number))
    );
  });
  const unchecked = issues.map((issue) => issue.number).filter((number) => !unblocked.has(number));
  return { issues, unchecked };
}

async function recordResumable(context: Context, unchecked: number[]): Promise<void> {
  const read = Symbol();
  context.resumableRead = read;
  if (unchecked.length === 0) {
    return;
  }
  const blocked: number[] = [];
  for (const issue of unchecked) {
    if (!(await hasNoBlocker(context, issue))) {
      blocked.push(issue);
    }
  }
  if (context.resumableRead === read) {
    context.recorder.record('queue.resumable', { blocked });
  }
}

async function hasNoBlocker(context: Context, issue: number): Promise<boolean> {
  const log = context.recorder.scope({ issue });
  return recordCommands(log, async () => {
    try {
      return (await context.ports.openBlockers(context.repo, issue)).length === 0;
    } catch (error) {
      log.event('blockers.unreadable', { error: message(error) });
      return false;
    }
  });
}

async function recordBlockers(context: Context, shown: QueuedIssue[]): Promise<void> {
  const read = Symbol();
  context.queueRead = read;
  if (shown.length === 0) {
    return;
  }
  const blockers = await Promise.all(
    shown.map(async ({ issue }) => {
      const log = context.recorder.scope({ issue });
      return recordCommands(log, async () => {
        try {
          return [issue, await context.ports.openBlockers(context.repo, issue)] as const;
        } catch (error) {
          log.event('blockers.unreadable', { error: message(error) });
          return [issue, []] as const;
        }
      });
    }),
  );
  if (context.queueRead === read) {
    context.recorder.record('queue.blockers', { blockers: Object.fromEntries(blockers) });
  }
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
