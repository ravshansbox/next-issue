import {
  AccountError,
  type AgentResult,
  failsBriefly,
  MissingCliError,
  passesWithTime,
} from './agents.mts';
import { evenWhenStopped, failIssue, refuseWhenStopped, runStopped } from '../shared/children.mts';
import { type Cli, type Config, type HuntSeverity, managedLabels } from '../shared/config.mts';
import { minutesToMs } from '../shared/durations.mts';
import { message } from '../shared/errors.mts';
import { readTextIfPresent } from '../shared/files.mts';
import type { HeldCheckouts, Repo } from '../shared/git.mts';
import type { Issue, IssueStatus } from '../shared/github.mts';
import type { Recorder } from './observe.mts';
import { REAL_CLOCK } from './poll.mts';
import type { Ports } from './ports.mts';
import { notesBlock } from './prompts.mts';
import type { Slot } from './slots.mts';
import { type IssueState, notesPath, type PendingHandOver, writeState } from '../shared/state.mts';
import type { IssueReport } from '../shared/summary.mts';
import { COMMENT_CUT, fitComment, paragraphs, withoutClosingReferences } from '../shared/text.mts';

export type Context = {
  repo: Repo;
  config: Config;
  claimCli: () => Cli;
  huntSeverity: () => HuntSeverity;
  base: string;
  stopAfterRound: () => boolean;
  halted: boolean;
  failedSetup?: number;
  setupBroken?: boolean;
  availableAgentCalls: number;
  recorder: Recorder;
  ports: Ports;
};

export type Run = {
  context: Context;
  issue: Issue;
  cli: Cli;
  log: Recorder;
  state: IssueState;
  branch: string;
  worktree: string;
  comments: string[];
  reply: string[];
  started: number;
  mainBroken: boolean;
  checksFailed: boolean;
  repairing: boolean;
  handedOver: boolean;
  resumed: boolean;
  earlierHandOver?: PendingHandOver;
  asides: string[];
  baseHead?: string;
  baseBriefing?: string;
  slot?: Slot;
};

export type Finished = { done: true; report: IssueReport };

export type Gate = Finished | { done: false; fixed: boolean };

export type Round = Finished | { done: false };

export const ROUND_CONTINUE: Round = { done: false };

export const GATE_PASSED: Gate = { done: false, fixed: false };

export const GATE_FIXED: Gate = { done: false, fixed: true };

export async function withNotes(
  context: Context,
  prompt: string,
  writable: boolean,
): Promise<string> {
  const path = notesPath(context.repo.root);
  const notes = await readTextIfPresent(path);
  return paragraphs([notesBlock(path, notes, writable, context.config.notesMaxChars), prompt]);
}

export class AgentChangedHead extends Error {
  constructor(role: string, failure?: unknown) {
    const failed = failure === undefined ? '' : ` The ${role} then failed: ${message(failure)}`;
    super(
      `The ${role} changed HEAD. The harness stopped without pushing or changing the worktree.${failed}`,
    );
  }
}

const AGENT_RETRY_WAIT_MS = 5_000;

async function holdFiles(job: Run, head: string): Promise<() => Promise<void>> {
  const { context, worktree, branch } = job;
  const { ports } = context;
  const restoreMerge = await ports.holdMerge(worktree);
  if (restoreMerge !== undefined) {
    return restoreMerge;
  }
  const edits = await ports.saveEdits(worktree);
  return async () => {
    await ports.discardChanges(worktree, head, branch);
    if (edits !== undefined) {
      await ports.restoreEdits(worktree, edits);
    }
  };
}

async function holdWorktree(job: Run, head: string): Promise<HeldCheckouts> {
  const restoreFiles = await holdFiles(job, head);
  const checkouts = await job.context.ports.holdNestedCheckouts(job.worktree);
  return {
    restore: async () => {
      await restoreFiles();
      await checkouts.restore();
    },
    drop: checkouts.drop,
  };
}

function parentFolders(path: string): string[] {
  const parts = path.split('/').slice(0, -1);
  return parts.map((_part, index) => `${parts.slice(0, index + 1).join('/')}/`);
}

function outermostPaths(paths: string[]): string[] {
  const listed = new Set(paths);
  return [...listed].filter(
    (path) => !parentFolders(path).some((folder) => folder !== path && listed.has(folder)),
  );
}

function createdPaths(before: string[], present: string[], folded: string[]): string[] {
  const known = new Set(before);
  const held = new Set(before.flatMap(parentFolders));
  const ignoredFolders = folded.filter((path) => path.endsWith('/'));
  return present
    .filter((path) => !known.has(path))
    .map((path) => {
      const ignored = ignoredFolders.find((folder) => path.startsWith(folder));
      if (ignored === undefined) {
        return path;
      }
      const created = parentFolders(path).find(
        (folder) => folder.length >= ignored.length && !held.has(folder),
      );
      return created ?? path;
    });
}

export async function recordIgnored(job: Run): Promise<void> {
  const { context, log, state, worktree } = job;
  const before = state.ignoredBefore;
  if (before === undefined) {
    return;
  }
  try {
    const present = await context.ports.ignoredPaths(worktree);
    const folded = await context.ports.ignoredPaths(worktree, true);
    const created = createdPaths(before, present, folded);
    if (created.length > 0) {
      state.ignoredByAgents = outermostPaths([...(state.ignoredByAgents ?? []), ...created]);
    }
  } catch (error) {
    log.event('ignored.fail', { error: message(error) });
  }
  delete state.ignoredBefore;
  await writeState(context.repo, state);
}

export async function ignoredByAgents(job: Run): Promise<string[]> {
  const recorded = job.state.ignoredByAgents ?? [];
  if (recorded.length === 0) {
    return [];
  }
  const present = await job.context.ports.ignoredPaths(job.worktree);
  const held = new Set([...present, ...present.flatMap(parentFolders)]);
  return recorded.filter((path) => held.has(path));
}

export async function runRole(
  job: Run,
  role: 'implementer' | 'reviewer' | 'fixer' | 'qa',
  prompt: string,
): Promise<AgentResult> {
  const { context } = job;
  const { config, ports } = context;
  const writable = role === 'implementer' || role === 'fixer' || role === 'qa';
  const model =
    (role === 'qa' ? config.models.implementer : config.models[role]) ?? config.models.default;
  const briefing = job.baseBriefing === undefined ? prompt : `${job.baseBriefing}\n\n${prompt}`;
  const request = {
    name: role,
    cwd: job.worktree,
    prompt: await withNotes(context, briefing, writable),
    cli: job.cli,
    model,
    timeoutMs: minutesToMs(config.agentTimeoutMinutes),
  };
  const took = (await job.slot?.take()) === true;
  let held: HeldCheckouts | undefined;
  try {
    const before = await ports.revision(job.worktree);
    const changedHead = async (): Promise<boolean> =>
      !runStopped() && (await ports.revision(job.worktree)) !== before;
    held = await holdWorktree(job, before);
    const { restore } = held;
    if (writable) {
      job.state.ignoredBefore = await ports.ignoredPaths(job.worktree);
      await writeState(context.repo, job.state);
    }
    const attempt = (): Promise<AgentResult> =>
      ports.runAgent(job.log, request).catch(async (failure: unknown) => {
        if (!(failure instanceof AccountError) && (await changedHead())) {
          throw new AgentChangedHead(role, failure);
        }
        throw failure;
      });
    const result = await attempt().catch(async (failure: unknown) => {
      if (runStopped() || failure instanceof AgentChangedHead || !failsBriefly(failure)) {
        throw failure;
      }
      job.log.event('agent.retry', { role, error: failure.message });
      await REAL_CLOCK.sleep(AGENT_RETRY_WAIT_MS);
      refuseWhenStopped();
      await restore();
      return attempt();
    });
    if (await changedHead()) {
      throw new AgentChangedHead(role);
    }
    context.availableAgentCalls += 1;
    return result;
  } catch (error) {
    if (error instanceof AccountError || error instanceof MissingCliError) {
      failIssue(error);
    }
    if (!passesWithTime(error)) {
      context.availableAgentCalls += 1;
    }
    throw error;
  } finally {
    await evenWhenStopped(() => recordIgnored(job));
    await held?.drop();
    if (took) {
      job.slot?.free();
    }
  }
}

export function fallbackTitle(issue: Issue): string {
  return titleSubject('fix', issue);
}

export function titleSubject(type: string, issue: Issue): string {
  return withoutClosingReferences(`${type}: ${issue.title}`, `${type}: the issue`);
}

export function commitMessage(subject: string, issue: Issue): string {
  return `${withoutIssueSuffix(subject)} (#${issue.number})`;
}

export function withoutIssueSuffix(subject: string): string {
  return subject.replace(/(?:\s*\(#\d+\))+\s*$/, '');
}

export async function setStatus(
  context: Context,
  issue: number,
  label: string,
  keep: string[] = [],
): Promise<void> {
  const { repo, config, ports } = context;
  const remove = managedLabels(config).filter((name) => !keep.includes(name));
  await ports.setLabel(repo, issue, label, remove);
}

export async function setNativeStatus(
  context: Context,
  log: Recorder,
  issue: number,
  status: IssueStatus,
): Promise<void> {
  try {
    await context.ports.setIssueStatus(context.repo, issue, status);
  } catch (error) {
    if (runStopped()) {
      throw error;
    }
    log.event('issue-status.fail', { status, error: message(error) });
  }
}

export async function commentOrLog(
  job: Run,
  heading: string,
  body: () => string | Promise<string>,
): Promise<void> {
  const { context, issue, log } = job;
  try {
    const text = fitComment(await body(), COMMENT_CUT);
    await context.ports.commentOnIssue(context.repo, issue.number, text);
  } catch (error) {
    if (runStopped()) {
      throw error;
    }
    log.event('comment.fail', { heading, error: message(error) });
  }
}
