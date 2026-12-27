import { runAgent } from './agents.mts';
import { failedCiLogs, rerunFailedCi, waitForCiChecks } from './ci-checks.mts';
import { run } from '../shared/exec.mts';
import { commitAll, saveSetupOutput } from '../shared/git-commit.mts';
import {
  baseMoved,
  isRevertedOnBase,
  pushBranch,
  pushToBase,
  reapplyRevert,
  revertOnBase,
  squashOnto,
} from './git-land.mts';
import { abortMerge, commitMerge, holdMerge, startMerge } from './git-merge.mts';
import {
  deleteBranch,
  deleteRemoteBranch,
  diff,
  diffFiles,
  discardChanges,
  disputeBranches,
  holdNestedCheckouts,
  ignoredPaths,
  isDirty,
  isLanded,
  isOnBase,
  isAncestor,
  issueBranches,
  latestSubject,
  mergeCommits,
  newerBaseHead,
  remoteBranchHead,
  resetKeepingEdits,
  revertInMerge,
  restoreEdits,
  revision,
  saveEdits,
  setAside,
  uncommit,
  worktreeTree,
} from '../shared/git.mts';
import {
  canWrite,
  closeIssue,
  commentOnIssue,
  createIssue,
  editIssueBody,
  findIssue,
  issueEditors,
  labeler,
  openBlockers,
  openIssues,
  setIssueStatus,
  threadComments,
  viewIssue,
} from '../shared/github.mts';
import { huntWorktree } from './hunt.mts';
import { ensureLabel, removeLabels, setLabel, setMachineLabel } from '../shared/labels.mts';
import {
  addWorktree,
  fastForwardBase,
  findWorktree,
  linkedWorktree,
  removeWorktree,
} from '../shared/worktree.mts';

export type SetupResult = { code: number; stderr: string; timedOut?: boolean };

async function runSetup(command: string, cwd: string, timeoutMs: number): Promise<SetupResult> {
  const env = { INIT_CWD: undefined, npm_config_user_agent: undefined };
  return run('bash', ['-c', command], { cwd, env, timeoutMs });
}

export type CheckResult = { code: number; output: string; timedOut: boolean };

async function runCheck(
  command: string,
  cwd: string,
  timeoutMs: number,
  tailChars?: number,
): Promise<CheckResult> {
  const result = await run('bash', ['-c', `exec 2>&1\n${command}`], { cwd, timeoutMs, tailChars });
  return { code: result.code, output: result.stdout, timedOut: result.timedOut };
}

export const PORTS = {
  abortMerge,
  addWorktree,
  baseMoved,
  canWrite,
  closeIssue,
  commentOnIssue,
  commitAll,
  commitMerge,
  createIssue,
  deleteBranch,
  deleteRemoteBranch,
  diff,
  diffFiles,
  discardChanges,
  disputeBranches,
  editIssueBody,
  ensureLabel,
  failedCiLogs,
  fastForwardBase,
  findIssue,
  findWorktree,
  holdMerge,
  holdNestedCheckouts,
  huntWorktree,
  ignoredPaths,
  isAncestor,
  isDirty,
  isLanded,
  isOnBase,
  isRevertedOnBase,
  issueBranches,
  issueEditors,
  labeler,
  latestSubject,
  linkedWorktree,
  mergeCommits,
  newerBaseHead,
  openBlockers,
  openIssues,
  pushBranch,
  pushToBase,
  reapplyRevert,
  remoteBranchHead,
  removeLabels,
  removeWorktree,
  rerunFailedCi,
  resetKeepingEdits,
  revertInMerge,
  revertOnBase,
  restoreEdits,
  revision,
  runAgent,
  saveEdits,
  runCheck,
  runFormat: runCheck,
  runSetup,
  saveSetupOutput,
  setAside,
  setIssueStatus,
  setLabel,
  setMachineLabel,
  squashOnto,
  startMerge,
  threadComments,
  uncommit,
  viewIssue,
  waitForCiChecks,
  worktreeTree,
};

export type Ports = typeof PORTS;
