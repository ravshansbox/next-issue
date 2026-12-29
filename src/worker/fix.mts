import { parseCommitSubject, parseResolved, parseSummary, parseUnrelated } from './agent-reply.mts';
import { type BudgetUse, budgetUse, refundIfCut } from './budget.mts';
import { runStopped } from '../shared/children.mts';
import { message } from '../shared/errors.mts';
import { commitLink } from '../shared/gh.mts';
import { minutesToMs } from '../shared/durations.mts';
import { succeeded } from '../shared/exec.mts';
import { type Format, FormatError, HookError } from '../shared/git-commit.mts';
import { escalateAndFinish } from './handover.mts';
import {
  commentOrLog,
  commitMessage,
  fallbackTitle,
  type Finished,
  type Run,
  runRole,
  withoutIssueSuffix,
} from './job.mts';
import type { AgentResult } from './agents.mts';
import { commentImplementation } from './plan.mts';
import { type FixKind, fixPrompt, formatPrompt, hookPrompt } from './prompts.mts';
import { pushBranch } from './branch-push.mts';
import { writeState } from '../shared/state.mts';
import {
  agentHeading,
  keepTail,
  paragraphs,
  type Participant,
  truncate,
  withoutClosingReferences,
} from '../shared/text.mts';

type NoChange = { unrelated: string } | { resolved: string };

export type Unfixed = {
  committed: false;
  unrelated?: string;
  resolved?: string;
  stray?: boolean;
} & Participant;

export type Fix = { committed: true } | Unfixed;

type CommitRole = 'implementer' | 'fixer' | 'qa';

export type ChangeNote = { agent: string; outcome: string; reply: string } & Participant;

type CommitOptions = {
  commit?: (worktree: string, message: string, format: Format) => Promise<boolean>;
  note?: ChangeNote;
};

const SUMMARY_CHARS = 300;

const MESSAGE_HOOKS = new Set(['prepare-commit-msg', 'commit-msg']);

const FIX_OUTCOMES: Record<FixKind, string> = {
  review: 'fixed review',
  checks: 'fixed checks',
  local: 'fixed local checks',
  tests: 'fixed tests',
  conflict: 'resolved conflict',
  revert: 'resolved revert conflict',
};

export function fixNote(kind: FixKind, result: AgentResult): ChangeNote {
  return {
    agent: 'Fixer',
    outcome: FIX_OUTCOMES[kind],
    reply: result.text,
    model: result.model,
    thinking: result.thinking,
  };
}

export function escalateCheckFix(
  job: Run,
  unrelated: string | undefined,
  checks: string,
  after = '',
): Promise<Finished> {
  if (unrelated === undefined) {
    return escalateAndFinish(
      job,
      `The fixer added no commit for the failed ${checks}.${after}`,
      'no fix commit',
    );
  }
  return escalateAndFinish(
    job,
    `The ${checks} fail for a reason this change did not cause: ${unrelated}${after}`,
    'unrelated failure',
  );
}

export async function fixRound(
  job: Run,
  reason: string,
  detail: string,
  earlier: string[],
  kind: FixKind,
): Promise<Fix> {
  const { context, issue, log, worktree } = job;
  const { ports } = context;
  const before = await ports.revision(worktree);
  const result = await runFixer(job, reason, detail, earlier, kind);
  const text = result.text;
  if (kind === 'review') {
    job.state.fixerReply = text;
  }
  const unrelated = parseUnrelated(text);
  if (unrelated !== undefined) {
    return disputedFix(job, before, reason, { unrelated }, kind, result);
  }
  const resolved = kind === 'review' ? parseResolved(text) : undefined;
  if (resolved !== undefined) {
    return disputedFix(job, before, reason, { resolved }, kind, result);
  }
  const subject = parseCommitSubject(text, `fix: address feedback on issue #${issue.number}`);
  const title = job.state.title;
  if (kind === 'checks') {
    job.state.changeTitle ??= title;
  }
  const committed = await commitWork(job, before, subject, 'fixer', {
    note: fixNote(kind, result),
  });
  if (kind === 'review' || kind === 'local' || kind === 'tests') {
    job.state.title = title;
  }
  if (!committed) {
    log.event('commit.empty', { reason });
    return { committed: false };
  }
  return { committed: true };
}

export async function runFixer(
  job: Run,
  reason: string,
  detail: string,
  earlier: string[],
  kind: FixKind,
): Promise<AgentResult> {
  const { issue, log } = job;
  return log.step('fix', { reason, cause: kind, ...fixBudget(job, kind) }, () =>
    runRole(job, 'fixer', fixPrompt(issue, job.comments, reason, detail, earlier, kind, job.reply)),
  );
}

function fixBudget(job: Run, kind: FixKind): BudgetUse {
  return budgetUse(job, kind === 'review' ? 'reviewRounds' : 'ciFixes');
}

async function disputedFix(
  job: Run,
  before: string,
  reason: string,
  note: NoChange,
  kind: FixKind,
  participant: Participant,
): Promise<Fix> {
  const { context, issue, log, worktree, branch } = job;
  const { ports } = context;
  const saved = await ports.commitAll(
    worktree,
    commitMessage(`fix: edits left by the ${kind === 'review' ? 'review' : 'check'} fixer`, issue),
    { hooks: false },
  );
  const disputed = await ports.revision(worktree);
  if (disputed === before) {
    return disputedNote(job, reason, note, { stray: false }, participant);
  }
  const aside = `${branch}-dispute-${disputed.slice(0, 7)}`;
  await ports.setAside(worktree, before, aside, branch);
  job.aside = aside;
  log.event('fix.aside', { branch: aside, saved });
  return disputedNote(job, reason, note, { stray: true, aside }, participant);
}

function disputedNote(
  job: Run,
  reason: string,
  note: NoChange,
  left: { stray: boolean; aside?: string },
  participant: Participant,
): Fix {
  const event = 'unrelated' in note ? 'fix.unrelated' : 'fix.resolved';
  job.log.event(event, { reason, note: Object.values(note)[0], ...left });
  return { committed: false, ...note, ...left, ...participant };
}

export async function commitWork(
  job: Run,
  before: string,
  subject: string,
  role: CommitRole,
  options: CommitOptions = {},
): Promise<boolean> {
  const { context, issue, log, state, worktree } = job;
  const { ports } = context;
  const commitChanges =
    options.commit ??
    ((cwd: string, message: string, format: Format) => ports.commitAll(cwd, message, { format }));
  const format = (): Promise<void> => formatWork(job);
  const notes = options.note === undefined ? [] : [options.note];
  let changed = options.note !== undefined;
  for (;;) {
    subject = withoutClosingReferences(withoutIssueSuffix(subject), fallbackTitle(issue));
    try {
      const committed = await commitChanges(worktree, commitMessage(subject, issue), format);
      if (committed) {
        log.event('commit', { subject });
      }
      if (!committed && (await ports.revision(worktree)) === before) {
        return false;
      }
      state.title = subject;
    } catch (error) {
      const fix = await hookFix(job, error, subject, role);
      subject = fix.subject;
      notes.push({
        agent: 'Fixer',
        outcome: fix.outcome,
        reply: fix.reply,
        model: fix.model,
        thinking: fix.thinking,
      });
      changed ||= fix.changed;
      continue;
    }
    if (state.phase === 'approved') {
      if (changed && state.landed === undefined) {
        state.phase = 'review';
        state.approvedHead = undefined;
      } else {
        state.approvedHead = await ports.revision(worktree);
      }
      await writeState(context.repo, state);
    }
    await pushBranch(job);
    for (const note of notes) {
      await commentChange(job, note);
    }
    return true;
  }
}

async function formatWork(job: Run): Promise<void> {
  const { context, log, worktree } = job;
  const { config, ports } = context;
  const command = config.commands.format;
  const result = await log.step('format', { cmd: command }, () =>
    ports.runFormat(
      command,
      worktree,
      minutesToMs(config.formatTimeoutMinutes),
      config.logMaxChars,
    ),
  );
  if (result.timedOut) {
    throw new FormatError(
      `the format command \`${command}\` did not finish in ${config.formatTimeoutMinutes} ${config.formatTimeoutMinutes === 1 ? 'minute' : 'minutes'}.`,
      result.output,
    );
  }
  if (!succeeded(result)) {
    throw new FormatError(
      `the format command \`${command}\` failed with code ${result.code}.`,
      result.output,
    );
  }
}

export async function commentChange(job: Run, note: ChangeNote): Promise<void> {
  const { context, worktree } = job;
  const { repo, ports } = context;
  const heading = agentHeading(note.agent, note.outcome, note);
  const details = async (): Promise<string[]> => {
    const summary = parseSummary(note.reply);
    return [
      commitLink(repo, await ports.revision(worktree)),
      summary === undefined ? '' : truncate(summary, SUMMARY_CHARS, '…'),
    ];
  };
  if (note.agent === 'Implementer') {
    await commentImplementation(job, heading, details);
    return;
  }
  await commentOrLog(job, heading, async () => paragraphs([heading, ...(await details())]));
}

async function hookFix(
  job: Run,
  error: unknown,
  subject: string,
  role: CommitRole,
): Promise<
  {
    subject: string;
    reply: string;
    outcome: string;
    changed: boolean;
  } & Participant
> {
  const { context, issue, log, state, comments } = job;
  const { repo, config } = context;
  const used = state.commitFixes ?? 0;
  if (!(error instanceof HookError) || runStopped() || used >= config.maxCommitFixes) {
    throw error;
  }
  state.commitFixes = used + 1;
  await writeState(repo, state);
  const output = keepTail(
    error instanceof FormatError ? error.output : message(error),
    config.logMaxChars,
  );
  log.event('commit.fail', { role, output });
  const roleName = role === 'qa' ? 'QA' : role;
  const prompt =
    error instanceof FormatError
      ? formatPrompt(issue, comments, roleName, error.failure, output, job.reply)
      : hookPrompt(issue, comments, roleName, output, job.reply);
  const before = await context.ports.worktreeTree(job.worktree);
  const fix = await refundIfCut(job, 'commitFixes', () =>
    log.step('commit-fix', { role, round: state.commitFixes, limit: config.maxCommitFixes }, () =>
      runRole(job, 'fixer', prompt),
    ),
  );
  return {
    subject: MESSAGE_HOOKS.has(error.hook ?? '') ? parseCommitSubject(fix.text, subject) : subject,
    reply: fix.text,
    outcome: error instanceof FormatError ? 'fixed format' : 'fixed commit hook',
    changed: (await context.ports.worktreeTree(job.worktree)) !== before,
    model: fix.model,
    thinking: fix.thinking,
  };
}
