import { HUNT_SEVERITIES, type HuntSeverity } from './config.mts';
import { mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { parseJson } from './errors.mts';
import { readTextIfPresent, replaceJson, replaceJsonNow, unlessMissing } from './files.mts';
import type { Repo } from './git.mts';
import { isRecord } from './records.mts';
import type { Participant } from './text.mts';

export const STATE_DIR = '.next-issue';

type Phase = 'claimed' | 'implemented' | 'review' | 'approved';

export type PendingHandOver = {
  reason: string;
  since?: string;
  labelled?: boolean;
  preserveWorktree?: boolean;
};

export type BranchRewrite = { from: string; to: string };

type KeptReviews = {
  inputs: string;
  replies: Record<string, Participant & { text: string }>;
};

export type IssueState = {
  issue: number;
  phase: Phase;
  branch: string;
  title?: string;
  changeTitle?: string;
  implementerReply?: string;
  qaReply?: string;
  qaHead?: string;
  qaKeptHead?: string;
  qaKeptCommit?: string;
  qaRed?: boolean;
  qaRedOutput?: string;
  qaAnswered?: boolean;
  answer?: string[];
  ignoredByAgents?: string[];
  ignoredBefore?: string[];
  testedHead?: string;
  unpostedQuestions?: string[];
  fixerReply?: string;
  ciFixes: number;
  commitFixes?: number;
  landed?: string[];
  pushing?: string;
  reverting?: string;
  reverted?: string;
  squashing?: string;
  reviewing?: string;
  keptReviews?: KeptReviews;
  branchHead?: string;
  branchRewrite?: BranchRewrite;
  setupBase?: string;
  setupHead?: string;
  approvedHead?: string;
  reviewRounds: number;
  reviewLog: ReviewRound[];
  handedOver?: boolean;
  checkLandedFirst?: boolean;
  pendingHandOver?: PendingHandOver;
  closing?: boolean;
  doneNote?: string;
  halted?: boolean;
  machineLabel?: string;
  fresh?: boolean;
  baseSeen?: string;
};

export type ReviewRound = {
  round: number;
  findings: string;
  dispute?: string;
  settled?: string;
};

export function stateDir(root: string): string {
  return join(root, STATE_DIR);
}

export function notesPath(root: string): string {
  return join(stateDir(root), 'notes.md');
}

export function huntInstructionsPath(root: string): string {
  return join(stateDir(root), 'hunt.md');
}

function huntCheckpointPath(root: string): string {
  return join(stateDir(root), 'hunt-base.json');
}

export async function readHuntCheckpoint(repo: Repo): Promise<string | undefined> {
  const path = huntCheckpointPath(repo.root);
  const text = await readTextIfPresent(path);
  if (text === undefined) {
    return undefined;
  }
  const parsed = parseJson(text, () => `the hunt checkpoint ${path} is not valid JSON`);
  if (!isRecord(parsed) || (parsed.baseSeen !== undefined && typeof parsed.baseSeen !== 'string')) {
    throw new Error(`the hunt checkpoint ${path} does not hold a valid checkpoint`);
  }
  return parsed.baseSeen;
}

export async function writeHuntCheckpoint(repo: Repo, baseSeen: string): Promise<void> {
  await mkdir(stateDir(repo.root), { recursive: true });
  await replaceJson(huntCheckpointPath(repo.root), { baseSeen });
}

export type HunterReply = {
  hunter: number;
  text: string;
  model?: string;
  thinking?: string;
};

export type ApprovedIssue = {
  title: string;
  severity: HuntSeverity;
  body: string;
  filing?: boolean;
};

export type HuntJudgement = {
  inputs: string;
  findings: HunterReply[];
  arguments: HunterReply[];
  judge?: Participant;
  limit?: { step: number; until: number };
  approved?: ApprovedIssue[];
};

function huntJudgementPath(root: string): string {
  return join(stateDir(root), 'hunt-judgement.json');
}

function isHunterReplies(value: unknown): value is HunterReply[] {
  return (
    Array.isArray(value) &&
    value.every(
      (reply) =>
        isRecord(reply) &&
        typeof reply.hunter === 'number' &&
        typeof reply.text === 'string' &&
        (reply.model === undefined || typeof reply.model === 'string') &&
        (reply.thinking === undefined || typeof reply.thinking === 'string'),
    )
  );
}

export function readApproved(value: unknown): ApprovedIssue[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const approved: ApprovedIssue[] = [];
  for (const item of value) {
    if (!isRecord(item)) {
      return undefined;
    }
    const { title, body, filing } = item;
    const severity = HUNT_SEVERITIES.find((known) => known === item.severity);
    if (typeof title !== 'string' || typeof body !== 'string' || severity === undefined) {
      return undefined;
    }
    approved.push({ title, severity, body, ...(filing === true && { filing }) });
  }
  return approved;
}

function readLimit(value: unknown): HuntJudgement['limit'] {
  return isRecord(value) && typeof value.step === 'number' && typeof value.until === 'number'
    ? { step: value.step, until: value.until }
    : undefined;
}

function readParticipant(value: unknown): Participant | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { model, thinking } = value;
  if (
    (model !== undefined && typeof model !== 'string') ||
    (thinking !== undefined && typeof thinking !== 'string')
  ) {
    return undefined;
  }
  return {
    ...(typeof model === 'string' ? { model } : {}),
    ...(typeof thinking === 'string' ? { thinking } : {}),
  };
}

export async function readHuntJudgement(repo: Repo): Promise<HuntJudgement | undefined> {
  const path = huntJudgementPath(repo.root);
  const text = await readTextIfPresent(path);
  if (text === undefined) {
    return undefined;
  }
  const parsed = parseJson(text, () => `the pending hunt judgement ${path} is not valid JSON`);
  if (
    !isRecord(parsed) ||
    typeof parsed.inputs !== 'string' ||
    !isHunterReplies(parsed.findings) ||
    !isHunterReplies(parsed.arguments)
  ) {
    throw new Error(`the pending hunt judgement ${path} does not hold a valid judgement`);
  }
  const limit = readLimit(parsed.limit);
  const approved = readApproved(parsed.approved);
  const judge = parsed.judge === undefined ? undefined : readParticipant(parsed.judge);
  if (parsed.judge !== undefined && judge === undefined) {
    throw new Error(`the pending hunt judgement ${path} does not hold a valid judgement`);
  }
  return {
    inputs: parsed.inputs,
    findings: parsed.findings,
    arguments: parsed.arguments,
    ...(judge && { judge }),
    ...(limit && { limit }),
    ...(approved && { approved }),
  };
}

export async function writeHuntJudgement(repo: Repo, judgement: HuntJudgement): Promise<void> {
  await mkdir(stateDir(repo.root), { recursive: true });
  await replaceJson(huntJudgementPath(repo.root), judgement);
}

export async function dropHuntJudgement(repo: Repo): Promise<void> {
  await rm(huntJudgementPath(repo.root), { force: true });
}

export function runsDir(root: string): string {
  return join(stateDir(root), 'runs');
}

function file(repo: Repo, issue: number): string {
  return join(stateDir(repo.root), `${issue}.json`);
}

export function readStateText(repo: Repo, issue: number): Promise<string | undefined> {
  return readTextIfPresent(file(repo, issue));
}

export async function readState(repo: Repo, issue: number): Promise<IssueState | undefined> {
  const text = await readStateText(repo, issue);
  if (text === undefined) {
    return undefined;
  }
  return parseState(file(repo, issue), text);
}

function parseState(path: string, text: string): IssueState {
  const parsed = parseJson(text, () => `the state file ${path} is not valid JSON`);
  if (!isState(parsed)) {
    throw new Error(`the state file ${path} does not hold a valid state`);
  }
  return parsed;
}

const PHASES: readonly unknown[] = ['claimed', 'implemented', 'review', 'approved'];

function isOptional(value: unknown, type: 'boolean' | 'number' | 'string'): boolean {
  return value === undefined || typeof value === type;
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isReviewRound(value: unknown): value is ReviewRound {
  return (
    isRecord(value) &&
    typeof value.round === 'number' &&
    typeof value.findings === 'string' &&
    isOptional(value.dispute, 'string') &&
    isOptional(value.settled, 'string')
  );
}

function isKeptReviews(value: unknown): value is KeptReviews {
  return (
    isRecord(value) &&
    typeof value.inputs === 'string' &&
    isRecord(value.replies) &&
    Object.values(value.replies).every(
      (reply) =>
        readParticipant(reply) !== undefined && isRecord(reply) && typeof reply.text === 'string',
    )
  );
}

function isBranchRewrite(value: unknown): value is BranchRewrite {
  return isRecord(value) && typeof value.from === 'string' && typeof value.to === 'string';
}

function isPending(value: unknown): value is PendingHandOver {
  return (
    isRecord(value) &&
    typeof value.reason === 'string' &&
    isOptional(value.since, 'string') &&
    isOptional(value.labelled, 'boolean') &&
    isOptional(value.preserveWorktree, 'boolean')
  );
}

function isState(value: unknown): value is IssueState {
  return (
    isRecord(value) &&
    typeof value.issue === 'number' &&
    PHASES.includes(value.phase) &&
    typeof value.branch === 'string' &&
    isOptional(value.title, 'string') &&
    isOptional(value.changeTitle, 'string') &&
    isOptional(value.implementerReply, 'string') &&
    isOptional(value.qaReply, 'string') &&
    isOptional(value.qaHead, 'string') &&
    isOptional(value.qaKeptHead, 'string') &&
    isOptional(value.qaKeptCommit, 'string') &&
    isOptional(value.qaRed, 'boolean') &&
    isOptional(value.qaRedOutput, 'string') &&
    isOptional(value.qaAnswered, 'boolean') &&
    (value.answer === undefined || isStrings(value.answer)) &&
    isOptional(value.testedHead, 'string') &&
    (value.ignoredByAgents === undefined || isStrings(value.ignoredByAgents)) &&
    (value.ignoredBefore === undefined || isStrings(value.ignoredBefore)) &&
    (value.unpostedQuestions === undefined || isStrings(value.unpostedQuestions)) &&
    isOptional(value.fixerReply, 'string') &&
    typeof value.ciFixes === 'number' &&
    isOptional(value.commitFixes, 'number') &&
    (value.landed === undefined || isStrings(value.landed)) &&
    isOptional(value.pushing, 'string') &&
    isOptional(value.reverting, 'string') &&
    isOptional(value.reverted, 'string') &&
    isOptional(value.squashing, 'string') &&
    isOptional(value.reviewing, 'string') &&
    (value.keptReviews === undefined || isKeptReviews(value.keptReviews)) &&
    isOptional(value.branchHead, 'string') &&
    (value.branchRewrite === undefined || isBranchRewrite(value.branchRewrite)) &&
    isOptional(value.setupBase, 'string') &&
    isOptional(value.setupHead, 'string') &&
    isOptional(value.approvedHead, 'string') &&
    typeof value.reviewRounds === 'number' &&
    Array.isArray(value.reviewLog) &&
    value.reviewLog.every(isReviewRound) &&
    isOptional(value.handedOver, 'boolean') &&
    isOptional(value.checkLandedFirst, 'boolean') &&
    (value.pendingHandOver === undefined || isPending(value.pendingHandOver)) &&
    isOptional(value.closing, 'boolean') &&
    isOptional(value.doneNote, 'string') &&
    isOptional(value.halted, 'boolean') &&
    isOptional(value.machineLabel, 'string') &&
    isOptional(value.fresh, 'boolean') &&
    isOptional(value.baseSeen, 'string')
  );
}

export async function savedIssues(repo: Repo): Promise<number[]> {
  const names = (await unlessMissing(() => readdir(stateDir(repo.root)))) ?? [];
  return names.flatMap((name) => {
    const match = /^(\d+)\.json$/.exec(name);
    return match === null ? [] : [Number(match[1])];
  });
}

export function heldByPerson(saved: IssueState | undefined): boolean {
  return saved !== undefined && saved.handedOver !== true && saved.pendingHandOver === undefined;
}

export function newState(issue: number, branch: string): IssueState {
  return { issue, phase: 'claimed', branch, ciFixes: 0, reviewRounds: 0, reviewLog: [] };
}

export function resetState(state: IssueState): IssueState {
  const {
    handedOver: _handedOver,
    pendingHandOver: _pending,
    closing: _closing,
    doneNote: _doneNote,
    approvedHead: _approvedHead,
    testedHead: _testedHead,
    answer: _answer,
    qaAnswered: _qaAnswered,
    ...rest
  } = state;
  const phase = rest.phase === 'approved' ? 'review' : rest.phase;
  const reset = { ...rest, phase, ciFixes: 0, commitFixes: 0, reviewRounds: 0, reviewLog: [] };
  const mayHaveLanded = (rest.landed ?? []).length > 0 || rest.pushing !== undefined;
  return mayHaveLanded ? { ...reset, checkLandedFirst: true } : reset;
}

export async function writeState(repo: Repo, state: IssueState): Promise<void> {
  await mkdir(stateDir(repo.root), { recursive: true });
  await replaceJson(file(repo, state.issue), state);
}

export function writeStateNow(repo: Repo, state: IssueState): void {
  replaceJsonNow(file(repo, state.issue), state);
}

export function planPath(repo: Repo, issue: number): string {
  return join(stateDir(repo.root), `plan-${issue}.md`);
}

export async function dropState(repo: Repo, issue: number): Promise<void> {
  await rm(file(repo, issue), { force: true });
  await rm(planPath(repo, issue), { force: true });
}
