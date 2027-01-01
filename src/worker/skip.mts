import type { Config } from '../shared/config.mts';
import { runStopped } from '../shared/children.mts';
import { elapsedMs } from '../shared/durations.mts';
import { errorMatches, message } from '../shared/errors.mts';
import { NETWORK_FAULT } from '../shared/gh.mts';
import type { Repo } from '../shared/git.mts';
import type { Issue, IssueSearchStart } from '../shared/github.mts';
import { handOverReply } from './hand-over-comments.mts';
import { dropClosed, stopNow } from './handover.mts';
import type { Context } from './job.mts';
import { hasForeignMachineLabel, hasLabel } from '../shared/labels.mts';
import type { IssueResult } from './loop.mts';
import type { Recorder } from './observe.mts';
import type { Ports } from './ports.mts';
import { heldByPerson, type IssueState, writeState } from '../shared/state.mts';
import type { IssueReport } from '../shared/summary.mts';
import { heldOnBase } from './unsettled.mts';

type Skip = 'stop-label' | 'not-ready' | 'in-flight';

export async function listedIssues(
  ports: Pick<Ports, 'openIssues'>,
  repo: Repo,
  labels: Config['labels'],
  budget: number,
  running?: ReadonlySet<number>,
): Promise<{
  issues: Issue[];
  hitLimit: boolean;
  unblocked: Issue[];
  blocked: Issue[];
  unblockedHitLimit: boolean;
  blockedHitLimit: boolean;
}> {
  const search = (blocked: boolean) =>
    machineEligibleIssues(budget, issueSearch(ports, repo, labels, blocked), running);
  const issues = new Map<number, Issue>();
  const unblocked = await search(false);
  const blocked = await search(true);
  for (const issue of [...unblocked, ...blocked]) {
    issues.set(issue.number, issue);
  }
  const unblockedHitLimit = unblocked.length === budget;
  const blockedHitLimit = blocked.length === budget;
  return {
    issues: [...issues.values()].sort((left, right) =>
      left.createdAt.localeCompare(right.createdAt),
    ),
    hitLimit: unblockedHitLimit || blockedHitLimit,
    unblocked,
    blocked,
    unblockedHitLimit,
    blockedHitLimit,
  };
}

function issueSearch(
  ports: Pick<Ports, 'openIssues'>,
  repo: Repo,
  { ready, needsHuman, done, inProgress, inReview }: Config['labels'],
  blocked: boolean,
) {
  const required = ready.length === 0 ? [] : [ready];
  const excluded = [needsHuman, done, inProgress, inReview];
  return (limit: number, created?: IssueSearchStart) =>
    ports.openIssues(repo, limit, required, excluded, [], blocked, created);
}

export async function* huntIssueBatches(
  ports: Pick<Ports, 'openIssues'>,
  repo: Repo,
  labels: Config['labels'],
  budget: number,
): AsyncGenerator<Issue[]> {
  yield await machineEligibleIssues(budget, issueSearch(ports, repo, labels, false));
  yield* machineEligibleBatches(
    budget,
    issueSearch(ports, repo, labels, true),
    undefined,
    Infinity,
  );
}

export function waitingIssues(
  ports: Pick<Ports, 'openIssues'>,
  repo: Repo,
  config: Config,
  running?: ReadonlySet<number>,
  { includeUnready = false } = {},
): Promise<Issue[]> {
  const { ready, needsHuman } = config.labels;
  const required = includeUnready || ready.length === 0 ? [] : [ready];
  return machineEligibleIssues(
    config.issueLimit,
    (limit, created) =>
      ports.openIssues(repo, limit, [needsHuman], [], required, undefined, created),
    running,
    Infinity,
  );
}

const SEARCH_CAP = 1_000;

async function machineEligibleIssues(
  initialSize: number,
  search: (limit: number, created?: IssueSearchStart) => Promise<Issue[]>,
  running?: ReadonlySet<number>,
  maximum = initialSize,
): Promise<Issue[]> {
  const issues: Issue[] = [];
  for await (const batch of machineEligibleBatches(initialSize, search, running, maximum)) {
    issues.push(...batch);
  }
  return issues;
}

async function* machineEligibleBatches(
  initialSize: number,
  search: (limit: number, created?: IssueSearchStart) => Promise<Issue[]>,
  running: ReadonlySet<number> | undefined,
  maximum: number,
): AsyncGenerator<Issue[]> {
  const eligible = new Set<number>();
  const pageSize = Math.min(initialSize, SEARCH_CAP);
  const paged = maximum === Infinity;
  let searchLimit = pageSize;
  let created: IssueSearchStart | undefined;
  while (true) {
    const found = await search(searchLimit, created);
    const batch: Issue[] = [];
    for (const issue of found) {
      if (
        !eligible.has(issue.number) &&
        !running?.has(issue.number) &&
        !hasForeignMachineLabel(issue.labels)
      ) {
        eligible.add(issue.number);
        batch.push(issue);
        if (eligible.size >= maximum) {
          break;
        }
      }
    }
    if (batch.length > 0) {
      yield batch;
    }
    const last = found.at(-1);
    if (eligible.size >= maximum || found.length < searchLimit || last === undefined) {
      return;
    }
    const sameTime = created?.at === last.createdAt;
    if (searchLimit < SEARCH_CAP && (!paged || sameTime)) {
      searchLimit = Math.min(searchLimit * 2, SEARCH_CAP);
    } else {
      created = { at: last.createdAt, exclusive: sameTime };
      if (paged) {
        searchLimit = pageSize;
      }
    }
  }
}

export function skipReason(
  issue: Issue,
  config: Config,
  resuming: boolean,
  answered = false,
): Skip | undefined {
  const has = (name: string) => hasLabel(issue.labels, name);
  const names = config.labels;
  const waiting = has(names.needsHuman) && !answered;
  if (has(names.done) || waiting) {
    return 'stop-label';
  }
  if (resuming) {
    return undefined;
  }
  if (names.ready.length > 0 && !has(names.ready)) {
    return 'not-ready';
  }
  if (has(names.inProgress) || has(names.inReview)) {
    return 'in-flight';
  }
  return undefined;
}

export async function skipReport(
  context: Context,
  log: Recorder,
  issue: Issue,
  saved: IssueState | undefined,
  started: number,
): Promise<IssueReport | undefined> {
  let answered: boolean;
  try {
    answered = await hasAnswer(context, issue, saved);
  } catch (error) {
    return readError(log, issue, saved, error, started);
  }
  const skip = savedSkipReason(issue, context.config, saved, answered);
  const halted = saved?.halted === true ? saved : undefined;
  let blockers: string[] = [];
  if (skip === undefined || halted !== undefined) {
    try {
      blockers = await context.ports.openBlockers(context.repo, issue.number);
      if (halted !== undefined && blockers.length > 0 && (await blockedByWriter(context, issue))) {
        await release(context, log, halted);
      }
    } catch (error) {
      return readError(log, issue, saved, error, started);
    }
  }
  if (skip !== undefined) {
    log.event('issue.skip', { title: issue.title, reason: skip });
    return skipped(issue);
  }
  if (blockers.length > 0) {
    return blockedSkip(log, issue, blockers);
  }
  return undefined;
}

export function blockedSkip(log: Recorder, issue: Issue, blockers: string[]): IssueReport {
  log.event('issue.skip', { title: issue.title, reason: 'blocked', blockers });
  return { ...skipped(issue), blocked: true };
}

export async function closedReport(
  context: Context,
  log: Recorder,
  issue: Issue,
  saved: IssueState | undefined,
  started: number,
  closing: boolean,
): Promise<IssueResult | undefined> {
  let fresh: Issue & { open: boolean };
  try {
    fresh = await context.ports.viewIssue(context.repo, issue.number);
  } catch (error) {
    return readError(log, issue, saved, error, started);
  }
  if (hasForeignMachineLabel(fresh.labels, saved?.machineLabel)) {
    return silentSkip(issue);
  }
  if (closing) {
    return undefined;
  }
  if (!fresh.open) {
    return dropClosed(context, log, issue, saved);
  }
  const answeredInList = hasLabel(issue.labels, context.config.labels.needsHuman);
  let answered: boolean;
  try {
    answered = answeredInList || (await hasAnswer(context, fresh, saved));
  } catch (error) {
    return readError(log, issue, saved, error, started);
  }
  const skip = savedSkipReason(fresh, context.config, saved, answered);
  if (skip === undefined) {
    return undefined;
  }
  log.event('issue.skip', { title: issue.title, reason: skip });
  return skipped(issue);
}

async function release(context: Context, log: Recorder, saved: IssueState): Promise<void> {
  delete saved.halted;
  await writeState(context.repo, saved);
  log.event('land.released', { held: heldOnBase(saved, context.base) });
}

async function blockedByWriter(context: Context, issue: Issue): Promise<boolean> {
  const { ports, repo } = context;
  for (const login of await ports.blockLinkers(repo, issue.number)) {
    if (await ports.canWrite(repo, login)) {
      return true;
    }
  }
  return false;
}

function needsAnswer(saved: IssueState | undefined): boolean {
  const pending = saved?.pendingHandOver;
  return pending?.preserveWorktree === true && pending.labelled !== true;
}

export function savedSkipReason(
  issue: Issue,
  config: Config,
  saved: IssueState | undefined,
  answered: boolean,
): Skip | undefined {
  return needsAnswer(saved) && !answered
    ? 'stop-label'
    : skipReason(issue, config, saved !== undefined, answered);
}

export async function hasAnswer(
  context: Context,
  issue: Issue,
  saved: IssueState | undefined,
): Promise<boolean> {
  if (!needsAnswer(saved) && !hasLabel(issue.labels, context.config.labels.needsHuman)) {
    return false;
  }
  if (heldByPerson(saved)) {
    return false;
  }
  return (await handOverReply(context, issue.number, saved?.pendingHandOver)).length > 0;
}

function readError(
  log: Recorder,
  issue: Issue,
  saved: IssueState | undefined,
  error: unknown,
  started: number,
): IssueReport {
  if (!runStopped()) {
    return { ...unclaimedError(log, issue, error, started), ...githubOutage(error) };
  }
  if (saved !== undefined) {
    return stopNow(log, issue, saved, started);
  }
  log.event('issue.stop', {});
  return { ...skipped(issue), outcome: 'stopped', ms: elapsedMs(started) };
}

export function unclaimedError(
  log: Recorder,
  issue: Issue,
  error: unknown,
  started: number,
): IssueReport {
  const { reason, ms } = logIssueError(log, error, started);
  return { ...skipped(issue), outcome: 'error', reason, ms };
}

export function githubOutage(error: unknown): Pick<IssueReport, 'unreachable'> {
  return errorMatches(error, NETWORK_FAULT) ? { unreachable: true } : {};
}

export function logIssueError(
  log: Recorder,
  error: unknown,
  started: number,
): { reason: string; ms: number } {
  const reason = message(error);
  const ms = elapsedMs(started);
  log.event('issue.error', { error: reason, ms });
  return { reason, ms };
}

export function silentSkip(issue: Issue): IssueResult {
  return { ...skipped(issue), silent: true };
}

function skipped(issue: Issue): IssueReport {
  return { issue: issue.number, outcome: 'skipped', ciFixes: 0, reviewRounds: 0, ms: 0 };
}
