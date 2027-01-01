import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { vi, type TestContext } from 'vitest';
import type { AgentRequest, AgentResult } from '../src/worker/agents.mts';
import type { CheckState } from '../src/worker/check-poll.mts';
import {
  refuseWhenStopped,
  runChildren,
  stopRunChildren,
  withRunChildren,
} from '../src/shared/children.mts';
import { type Config, parseConfig } from '../src/shared/config.mts';
import { HookError } from '../src/shared/git-commit.mts';
import { BranchConflict } from '../src/worker/git-land.mts';
import type { Repo } from '../src/shared/git.mts';
import type { Comment, Issue } from '../src/shared/github.mts';
import type { Context } from '../src/worker/job.mts';
import { runIssues } from '../src/worker/loop.mts';
import { Recorder } from '../src/worker/observe.mts';
import { pendingIssueBatch } from '../src/worker/pending.mts';
import { processIssue } from '../src/worker/pipeline.mts';
import type { Ports } from '../src/worker/ports.mts';
import { type IssueState, readState, writeState } from '../src/shared/state.mts';
import type { IssueReport } from '../src/shared/summary.mts';
import type { Verdict } from '../src/worker/verdict.mts';
import { fullDisk } from './full-disk.mts';
import { tempDir } from './temp-dir.mts';
export const ISSUE: Issue = {
  number: 7,
  title: 'Add a flag',
  body: 'Please add it.',
  createdAt: '2026-01-01T00:00:00Z',
  labels: ['status:todo'],
};

const MAINTAINER = 'maintainer';

export const APPROVE: Verdict = { summary: 'Good.', findings: [] };

export const SAVED: IssueState = {
  issue: 7,
  phase: 'review',
  branch: 'issue-7',
  ciFixes: 2,
  reviewRounds: 1,
  reviewLog: [{ round: 1, findings: '- old' }],
};

export function changes(...details: string[]): Verdict {
  return {
    summary: 'Please fix.',
    findings: details.map((detail) => ({ severity: 'blocking' as const, detail })),
  };
}

export function minor(...details: string[]): Verdict {
  return {
    summary: 'Taste.',
    findings: details.map((detail) => ({ severity: 'minor' as const, detail })),
  };
}

export function result(text: string): AgentResult {
  return {
    text,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    turns: 1,
    toolCalls: 0,
    ms: 1,
  };
}

export const HARNESS_COMMANDS = {
  setup: 'npm ci',
  format: 'npm run format',
  typecheck: 'npm run typecheck',
  lint: 'npm run lint',
  testChanged: 'npm run test',
};

export const PUSH_REJECTED = '! [rejected] HEAD -> main (fetch first)';

export type Plan = {
  config?: Partial<Config>;
  verdicts?: Verdict[];
  commits?: Array<boolean | string | Error>;
  diff?: string;
  baseLogs?: string;
  changedFiles?: string[];
  setupCode?: number;
  setupTimedOut?: boolean;
  selfCommit?: 'implementer' | 'fixer';
  fail?: keyof Ports;
  fixerText?: string | string[];
  qaText?: string | string[];
  implementerText?: string[];
  saved?: IssueState;
  head?: number;
  reviewerWrites?: boolean;
  reviewerCommits?: boolean;
  fixerWrites?: boolean;
  issue?: Issue;
  fresh?: Issue;
  freshEditor?: string;
  freshFails?: boolean;
  baseUpdated?: boolean;
  remoteHead?: string;
  landedBaseUpdated?: boolean;
  landedFetchFails?: boolean;
  blockers?: string[];
  merges?: Array<string[] | undefined>;
  mergeResolved?: boolean;
  mergeHook?: string;
  pushRejects?: number;
  pushRefused?: string;
  pushLandsAndFails?: boolean;
  branchPushFails?: string;
  pushLandsAndStops?: boolean;
  baseFetchFails?: boolean;
  baseMoved?: boolean;
  revertFails?: boolean;
  revertLandsAndStops?: boolean;
  reapplyConflicts?: boolean;
  reapplyStops?: boolean;
  fixerThrows?: boolean;
  agentFailures?: Array<Error | undefined>;
  open?: Issue[];
  closed?: Issue[];
  unlisted?: Issue[];
  viewedLabels?: string[];
  baseChecks?: CheckState[];
  rerunChecks?: CheckState[];
  rerunFails?: boolean;
  rerunDone?: string[];
  pressDuring?: string;
  stopNowDuring?: string;
  hangDuring?: string;
  stopNowDuringSetup?: boolean;
  checkCodes?: Array<number | 'timeout'>;
  formatCodes?: Array<number | 'timeout'>;
  stopNowDuringCheck?: boolean;
  stopNowOnLabel?: string;
  disputes?: string[];
  earlier?: string;
  thread?: Array<{ author: string; body: string; url?: string; createdAt?: string }>;
  writers?: string[];
  blockLinkers?: string[];
  editors?: { body: string; title: string };
  current?: { title: string; body: string };
  accessFails?: boolean;
  hunterText?: string;
  baseCommit?: string;
  root?: string;
  onEvent?: (record: Record<string, unknown>) => void;
  runLogFails?: boolean;
};

export type Harness = {
  context: Context;
  labels: Array<{ number: number; label: string }>;
  machines: number[];
  statuses: Array<{ number: number; status: string }>;
  removable: string[][];
  prompts: Array<{ role: string; prompt: string }>;
  messages: string[];
  comments: string[];
  issueNotes: Array<{ number: number; body: string }>;
  bodies: Array<{ number: number; body: string }>;
  discards: number;
  setups: string[];
  checks: Array<{ command: string; head: string }>;
  formats: string[];
  baseMerges: number;
  mergeAborts: string[];
  deleted: string[];
  pushed: Array<{ branch: string; head: string; expected: string }>;
  remoteDeleted: string[];
  landed: string[];
  localBase: string | undefined;
  reverts: Array<{ shas: string[]; message: string }>;
  reapplies: string[];
  closed: number[];
  baseWaits: string[];
  reruns: string[];
  branches: string[];
  starts: boolean[];
  asides: Array<{ target: string; aside: string }>;
  saves: number;
  threads: number[];
  events: Array<Record<string, unknown>>;
  hunts: string[];
  head: () => string;
  stopNow: () => void;
  hung: Promise<void>;
  failHung: () => void;
  run: () => Promise<IssueReport>;
  state: () => Promise<IssueState | undefined>;
};

export async function harness(t: TestContext, plan: Plan = {}): Promise<Harness> {
  vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
  const root = plan.root ?? (await tempDir());
  const repo = { owner: 'acme', name: 'tool', root };
  const cli = plan.config?.cli;
  const config = {
    ...parseConfig({ commands: HARNESS_COMMANDS, ...(cli && { cli }) }),
    ...plan.config,
  };
  const issue = plan.issue ?? ISSUE;
  if (plan.saved !== undefined) {
    await writeState(repo, plan.saved);
  }

  const baseChecks = [...(plan.baseChecks ?? [])];
  const rerunChecks = [...(plan.rerunChecks ?? [])];
  let rerun = false;
  const rerunDone = new Set(plan.rerunDone ?? []);
  const verdicts = [...(plan.verdicts ?? [])];
  const commits = [...(plan.commits ?? [])];
  const merges = [...(plan.merges ?? [])];
  const checkCodes = [...(plan.checkCodes ?? [])];
  const formatCodes = [...(plan.formatCodes ?? [])];
  let rejects = plan.pushRejects ?? 0;
  const fixerTexts = Array.isArray(plan.fixerText) ? [...plan.fixerText] : [];
  const qaTexts = Array.isArray(plan.qaText) ? [...plan.qaText] : [];
  const implementerTexts = [...(plan.implementerText ?? [])];
  const agentFailures = [...(plan.agentFailures ?? [])];
  const worktree = join(root, 'worktree');
  const worktreeOf = (number: number): string =>
    number === issue.number ? worktree : `${worktree}-${number}`;
  const heads = new Map([[worktree, plan.head ?? Number(plan.saved?.branchHead ?? 0)]]);
  const headOf = (cwd: string): number =>
    heads.get(cwd) ?? Number(cwd.slice(worktree.length + 1)) * 1000;
  const moveHead = (cwd: string, to: number): void => void heads.set(cwd, to);
  const advance = (cwd: string, by = 1): void => moveHead(cwd, headOf(cwd) + by);
  let remoteBase: string | undefined;
  let pressed = false;
  let removed = false;
  const children = runChildren();
  let hang = (): void => undefined;
  const hung = new Promise<void>((resolve) => {
    hang = resolve;
  });
  let failHung = (): void => undefined;
  const stuck = new Promise<never>((_resolve, reject) => {
    failHung = () => reject(new Error('killed'));
  });
  stuck.catch(() => undefined);
  const hangIf = async (name: string): Promise<void> => {
    if (name === plan.hangDuring) {
      hang();
      await stuck;
    }
  };
  const state: Harness = {
    context: undefined as unknown as Context,
    labels: [],
    machines: [],
    statuses: [],
    removable: [],
    prompts: [],
    messages: [],
    comments: [],
    issueNotes: [],
    bodies: [],
    discards: 0,
    setups: [],
    checks: [],
    formats: [],
    baseMerges: 0,
    mergeAborts: [],
    deleted: [],
    pushed: [],
    remoteDeleted: [],
    landed: [],
    localBase: undefined,
    reverts: [],
    reapplies: [],
    closed: [],
    baseWaits: [],
    reruns: [],
    branches: [],
    starts: [],
    asides: [],
    saves: 0,
    threads: [],
    events: [],
    hunts: [],
    head: () => String(headOf(worktree)),
    stopNow: () => stopRunChildren(children),
    hung,
    failHung,
    run: () => withRunChildren(children, () => processIssue(state.context, issue)),
    state: () => readState(repo, issue.number),
  };

  let editorReads = 0;
  const ports: Ports = {
    canWrite: async (_repo, login) => {
      if (plan.accessFails === true) {
        throw new Error('gh: HTTP 500');
      }
      return login === MAINTAINER || (plan.writers ?? []).includes(login);
    },
    addWorktree: async (_repo, number, branch, _base, _remote, start) => {
      state.branches.push(branch);
      state.starts.push(start);
      if (number !== issue.number) {
        await mkdir(worktreeOf(number), { recursive: true });
      }
      return {
        path: worktreeOf(number),
        baseUpdated: plan.baseUpdated ?? true,
        remoteHead: plan.remoteHead ?? '',
        baseHead: plan.baseCommit ?? 'base',
      };
    },
    fastForwardBase: async () => {
      if (plan.landedFetchFails === true) {
        throw new Error('git fetch: could not resolve host');
      }
      if (plan.landedBaseUpdated === false) {
        return false;
      }
      state.localBase = remoteBase;
      return true;
    },
    closeIssue: async (_repo, number) => {
      state.closed.push(number);
    },
    commentOnIssue: async (_repo, number, body) => {
      if (body.length > 65536) {
        throw new Error('gh: HTTP 422: body is too long (maximum is 65536 characters)');
      }
      state.issueNotes.push({ number, body });
      state.comments.push(body);
    },
    commitAll: async (cwd, commitMessage, options) => {
      if (options?.hooks === false && options.format === undefined) {
        if (plan.fixerWrites !== true) {
          return false;
        }
        state.saves += 1;
        advance(cwd, state.saves);
        return true;
      }
      await options?.format?.();
      state.messages.push(commitMessage);
      const committed = commits.shift() ?? true;
      if (typeof committed === 'string') {
        throw new HookError(committed);
      }
      if (committed instanceof Error) {
        throw committed;
      }
      if (committed) {
        advance(cwd);
      }
      return committed;
    },
    deleteBranch: async (_repo, branch) => {
      state.deleted.push(branch);
      return true;
    },
    deleteRemoteBranch: async (_repo, _remote, branch) => {
      state.remoteDeleted.push(branch);
      return true;
    },
    diff: async () => plan.diff ?? 'the diff',
    diffFiles: async () => plan.changedFiles ?? [],
    editComment: async () => undefined,
    editIssueBody: async (_repo, number, body) => {
      state.bodies.push({ number, body });
    },
    holdMerge: async () => undefined,
    holdNestedCheckouts: async () => ({ restore: async () => {}, drop: async () => {} }),
    saveEdits: async () => undefined,
    worktreeTree: async () => String(state.prompts.length),
    restoreEdits: async () => undefined,
    discardChanges: async (cwd, target) => {
      state.discards += 1;
      const moved = String(headOf(cwd)) !== target;
      moveHead(cwd, Number(target));
      return moved || plan.reviewerWrites === true;
    },
    disputeBranches: async () => plan.disputes ?? [],
    issueBranches: async () => [],
    linkedWorktree: async (_repo, number) => (removed ? undefined : worktreeOf(number)),
    newerBaseHead: async () => ({ relation: 'same' }),
    isRevertedOnBase: async () => false,
    remoteBranchHead: async () => '',
    removeLabels: async () => undefined,
    ensureLabel: async () => undefined,
    failedCiLogs: async () => {
      await hangIf('logs');
      return plan.baseLogs ?? 'the failed main logs';
    },
    findWorktree: async (_repo, number) => (removed ? undefined : worktreeOf(number)),
    huntWorktree: async (_repo, base) => {
      state.hunts.push(base);
      return { path: join(root, 'hunt'), commit: plan.baseCommit ?? 'base' };
    },
    ignoredPaths: async () => [],
    isDirty: async () => plan.fixerWrites === true,
    latestSubject: async () => plan.earlier,
    openBlockers: async () => plan.blockers ?? [],
    openIssues: async () => [...(plan.open ?? [])],
    startMerge: async (_worktree, base, remote) => {
      state.baseMerges += 1;
      return { target: `${remote}/${base}`, files: merges.shift(), unmarked: [] };
    },
    squashOnto: async (cwd, _target, commitMessage, format) => {
      await format?.();
      state.messages.push(commitMessage);
      advance(cwd);
      return true;
    },
    pushToBase: async (cwd) => {
      if (plan.pushRefused !== undefined) {
        return { pushed: false, error: plan.pushRefused };
      }
      if (rejects > 0) {
        rejects -= 1;
        return { pushed: false, error: PUSH_REJECTED };
      }
      state.landed.push(String(headOf(cwd)));
      remoteBase = String(headOf(cwd));
      if (plan.pushLandsAndStops === true) {
        stopRunChildren(children);
        return { pushed: false, error: PUSH_REJECTED };
      }
      return plan.pushLandsAndFails === true
        ? { pushed: false, error: PUSH_REJECTED }
        : { pushed: true };
    },
    pushBranch: async (cwd, _remote, branch, expected) => {
      if (plan.branchPushFails !== undefined) {
        return { pushed: false, error: plan.branchPushFails };
      }
      state.pushed.push({ branch, head: String(headOf(cwd)), expected });
      return { pushed: true };
    },
    baseMoved: async () => plan.pushRefused === undefined,
    isOnBase: async (_worktree, _base, _remote, sha) => {
      refuseWhenStopped();
      if (plan.baseFetchFails === true) {
        throw new Error('fetch failed');
      }
      return state.landed.includes(sha) || plan.baseMoved === true;
    },
    reapplyRevert: async () => false,
    revertOnBase: async (cwd, revert) => {
      state.reverts.push({ shas: revert.shas, message: revert.message });
      state.reapplies.push(revert.reapply);
      if (plan.revertFails === true) {
        return 'failed';
      }
      const reverted = String(headOf(cwd) + 1);
      await revert.pushing(reverted);
      if (plan.revertLandsAndStops === true) {
        state.landed.push(reverted);
        stopRunChildren(children);
        refuseWhenStopped();
      }
      remoteBase = reverted;
      advance(cwd);
      await revert.confirmed(reverted);
      if (plan.reapplyConflicts === true) {
        throw new BranchConflict(['a.txt']);
      }
      if (plan.reapplyStops === true) {
        stopRunChildren(children);
        refuseWhenStopped();
      }
      advance(cwd);
      return 'pushed';
    },
    commitMerge: async (cwd, merge, commitMessage) => {
      state.messages.push(commitMessage);
      if (merge.files.length > 0 && plan.mergeHook !== undefined && state.messages.length === 2) {
        throw new HookError(plan.mergeHook, 'commit-msg');
      }
      if (plan.mergeResolved === false) {
        return false;
      }
      advance(cwd);
      return true;
    },
    abortMerge: async (cwd, target) => {
      if (removed) {
        throw new Error(`spawn git ENOENT: ${cwd}`);
      }
      state.mergeAborts.push(target);
      moveHead(cwd, Number(target));
    },
    removeWorktree: async () => {
      removed = true;
      return true;
    },
    rerunFailedCi: async (_repo, sha, _branch, started = () => undefined) => {
      if (rerunDone.has(sha)) {
        return [];
      }
      state.reruns.push(sha);
      await hangIf('rerun');
      if (plan.rerunFails === true) {
        throw new Error('run 41 cannot be rerun');
      }
      rerunDone.add(sha);
      started({ id: 41, attempt: 1 });
      rerun = true;
      return ['41'];
    },
    revision: async (cwd) => String(headOf(cwd)),
    isLanded: async () => plan.baseMoved === true,
    runAgent: async (_recorder, request: AgentRequest) => {
      state.prompts.push({ role: request.name, prompt: request.prompt });
      pressed ||= request.name === plan.pressDuring;
      if (request.name === plan.stopNowDuring) {
        stopRunChildren(children);
        throw new Error('The run stopped.');
      }
      await hangIf(request.name);
      const failure = request.name === 'hunter' ? undefined : agentFailures.shift();
      if (failure !== undefined) {
        throw failure;
      }
      if (request.name === 'reviewer') {
        if (plan.reviewerCommits === true) {
          advance(request.cwd);
        }
        const verdict = plan.verdicts === undefined ? APPROVE : verdicts.shift();
        return result(
          verdict === undefined
            ? 'reviewed'
            : `reviewed\n\n\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\``,
        );
      }
      if (request.name === 'hunter') {
        return result(plan.hunterText ?? 'Nothing found.\nissue: none');
      }
      if (plan.selfCommit === request.name) {
        advance(request.cwd);
      }
      if (request.name === 'fixer' && plan.fixerThrows === true) {
        throw new Error('the fixer timed out');
      }
      if (request.name === 'fixer' && plan.fixerText !== undefined) {
        const next = Array.isArray(plan.fixerText) ? fixerTexts.shift() : plan.fixerText;
        if (next !== undefined) {
          return result(next);
        }
      }
      if (request.name === 'qa') {
        const next = Array.isArray(plan.qaText) ? qaTexts.shift() : plan.qaText;
        return result(next ?? 'no-tests: no behaviour to test');
      }
      const implementerText = request.name === 'implementer' ? implementerTexts.shift() : undefined;
      return result(implementerText ?? `commit: fix: work on #${issue.number}`);
    },
    runSetup: async (command) => {
      state.setups.push(command);
      if (plan.stopNowDuringSetup === true) {
        stopRunChildren(children);
        return { code: 130, stderr: '', timedOut: false };
      }
      return { code: plan.setupCode ?? 0, stderr: '', timedOut: plan.setupTimedOut };
    },
    runCheck: async (command, cwd) => {
      state.checks.push({ command, head: String(headOf(cwd)) });
      if (plan.stopNowDuringCheck === true) {
        stopRunChildren(children);
        return { code: 143, output: '', timedOut: false };
      }
      const code = checkCodes.shift() ?? 0;
      if (code === 'timeout') {
        return { code: 143, output: `${command} hung`, timedOut: true };
      }
      return { code, output: code === 0 ? 'ok' : `${command} broke`, timedOut: false };
    },
    runFormat: async (command) => {
      state.formats.push(command);
      const code = formatCodes.shift() ?? 0;
      if (code === 'timeout') {
        return { code: 143, output: `${command} hung`, timedOut: true };
      }
      return {
        code,
        output: code === 0 ? '' : `${command}: syntax error in src/a.ts`,
        timedOut: false,
      };
    },
    saveSetupOutput: async () => {},
    uncommit: async () => {},
    resetKeepingEdits: async () => {},
    mergeCommits: async () => undefined,
    revertInMerge: async (_cwd, merged) => merged,
    isAncestor: async () => true,
    setAside: async (cwd, target, aside) => {
      state.asides.push({ target, aside });
      moveHead(cwd, Number(target));
    },
    setLabel: async (_repo, number, label, remove) => {
      refuseWhenStopped();
      state.labels.push({ number, label });
      state.removable.push(remove);
      if (label === plan.stopNowOnLabel) {
        stopRunChildren(children);
        refuseWhenStopped();
      }
    },
    setMachineLabel: async (_repo, number) => {
      refuseWhenStopped();
      state.machines.push(number);
      return true;
    },
    setIssueStatus: async (_repo, number, status) => {
      refuseWhenStopped();
      state.statuses.push({ number, status });
    },
    blockLinkers: async () => plan.blockLinkers ?? [MAINTAINER],
    issueEditors: async () => {
      editorReads += 1;
      const checked = plan.current ?? { title: issue.title, body: issue.body };
      const editors = plan.editors ?? { body: MAINTAINER, title: MAINTAINER };
      if (editorReads === 1) {
        return { ...checked, editors };
      }
      if (plan.freshFails === true) {
        throw new Error('the port broke');
      }
      return {
        title: checked.title,
        body: plan.fresh?.body ?? checked.body,
        editors: { ...editors, body: plan.freshEditor ?? editors.body },
      };
    },
    threadComments: async (_repo, number) => {
      state.threads.push(number);
      return plan.thread ?? [];
    },
    viewIssue: async (_repo, number) => {
      const closed = (plan.closed ?? []).find((entry) => entry.number === number);
      return closed === undefined
        ? {
            ...([...(plan.open ?? []), ...(plan.unlisted ?? [])].find(
              (entry) => entry.number === number,
            ) ?? issue),
            ...(plan.viewedLabels === undefined ? {} : { labels: plan.viewedLabels }),
            open: true,
          }
        : { ...closed, open: false };
    },
    waitForCiChecks: async (_repo, sha) => {
      if (rerun) {
        rerun = false;
        return rerunChecks.shift() ?? 'fail';
      }
      state.baseWaits.push(sha);
      return baseChecks.shift() ?? 'pass';
    },
  };
  if (plan.fail !== undefined) {
    (ports[plan.fail] as unknown) = async () => {
      throw new Error('the port broke');
    };
  }

  const recorder = await Recorder.create(
    root,
    (record) => {
      state.events.push(record);
      plan.onEvent?.(record);
    },
    plan.runLogFails === true ? fullDisk : undefined,
  );
  t.onTestFinished(async () => {
    await recorder.close();
  });
  state.context = {
    repo,
    config,
    claimCli: () => config.cli,
    huntSeverity: () => config.huntSeverity,
    base: 'main',
    stopAfterRound: () => pressed,
    availableAgentCalls: 0,
    recorder,
    ports,
  };
  return state;
}

export function roles(target: Harness): string[] {
  return target.prompts.map((entry) => entry.role);
}

export async function runLoop(
  target: Harness,
  concurrency = target.context.config.concurrency,
): Promise<IssueReport[]> {
  const { context } = target;
  const { reports } = await runIssues({
    issues: (running) => pendingIssueBatch(context, running),
    process: (issue, slot) => processIssue(context, issue, slot),
    stop: () => false,
    concurrency,
  });
  return reports;
}

export function commentThread(target: Harness, earlier: Comment[] = []) {
  const thread: Comment[] = [];
  let posted = 0;
  const add = (author: string, body: string): string => {
    posted += 1;
    const url = `https://github.com/acme/tool/issues/7#issuecomment-${posted}`;
    const createdAt = new Date(Date.UTC(2026, 0, 1, 0, 0, posted)).toISOString();
    thread.push({ author, body, url, createdAt });
    return url;
  };
  for (const comment of earlier) {
    add(comment.author, comment.body);
  }
  const commentOnIssue = target.context.ports.commentOnIssue;
  Object.assign(target.context.ports, {
    commentOnIssue: async (repo: Repo, issue: number, body: string) => {
      await commentOnIssue(repo, issue, body);
      return add(MAINTAINER, body);
    },
    editComment: async (_repo: Repo, url: string, body: string) => {
      const comment = thread.find((entry) => entry.url === url);
      if (comment === undefined) {
        throw new Error('gh: HTTP 404');
      }
      const recorded = target.comments.indexOf(comment.body);
      if (recorded !== -1) {
        target.comments[recorded] = body;
      }
      comment.body = body;
    },
    threadComments: async () => thread.map((comment) => ({ ...comment })),
  });
  return { comments: thread, add };
}

export function commentFails(target: Harness, error: string): void {
  const commentOnIssue = target.context.ports.commentOnIssue;
  target.context.ports.commentOnIssue = async (repo, issue, body) => {
    if (body.includes('needs help')) {
      throw new Error(error);
    }
    return commentOnIssue(repo, issue, body);
  };
}
