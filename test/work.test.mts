import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { AccountError } from '../src/worker/agents.mts';
import { processIssue } from '../src/worker/pipeline.mts';
import { clones, git } from './clones.mts';
import { changes, harness, ISSUE, roles } from './harness.mts';
import { useGit, writeFiles } from './real-git.mts';

test('the worker implements, reviews and finishes a clean issue', async (t) => {
  const target = await harness(t);
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(report.reason).toBe(undefined);
  expect(report.reviewRounds).toBe(1);
  expect(report.ciFixes).toBe(0);
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer']);
  expect(target.pushed.some(({ head }) => head === '1')).toBeTruthy();
  expect(target.landed).toStrictEqual(['2']);
  expect(target.closed).toStrictEqual([7]);
  expect(await target.state()).toBe(undefined);
  expect(target.deleted).toStrictEqual(['7']);
  expect(target.comments[1]!).toMatch(/Review: approved/);
});

test('a user with several issues at once gets their worktrees made one at a time', async (t) => {
  const target = await harness(t);
  const ports = target.context.ports;
  let active = 0;
  let most = 0;
  const addWorktree = ports.addWorktree;
  ports.addWorktree = async (...args) => {
    active += 1;
    most = Math.max(most, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active -= 1;
    return addWorktree(...args);
  };
  await Promise.all([
    processIssue(target.context, ISSUE),
    processIssue(target.context, { ...ISSUE, number: 8 }),
  ]);
  expect(target.branches.toSorted()).toStrictEqual(['7', '8']);
  expect(most).toBe(1);
});

test('the worker logs a base that stays behind', async (t) => {
  const target = await harness(t, { baseUpdated: false });
  await target.run();
  expect(target.context.recorder.summary().counts['base.behind']).toBe(1);
});

test('the worker logs no base.behind event when it fast-forwards the base', async (t) => {
  const target = await harness(t);
  await target.run();
  expect(target.context.recorder.summary().counts['base.behind']).toBe(undefined);
});

test('the worker puts the status labels on the issue alone', async (t) => {
  const target = await harness(t);
  await target.run();
  expect(target.labels).toStrictEqual([
    { number: 7, label: 'status:in-progress' },
    { number: 7, label: 'status:in-review' },
    { number: 7, label: 'status:done' },
  ]);
});

test('the worker reports an error and hands the issue over when a step throws', async (t) => {
  const target = await harness(t, { fail: 'pushToBase' });
  const report = await target.run();
  expect(report.outcome).toBe('error');
  expect(report.reason!).toMatch(/the port broke/);
  expect(target.labels.at(-1)?.label).toBe('status:needs-human');
  expect((await target.state())?.phase).toBe('approved');
});

test('the worker starts the worktree of a new issue from the base branch', async (t) => {
  const target = await harness(t);
  await target.run();
  expect(target.starts).toStrictEqual([true]);
});

test('an implementer that leaves only its own commit gets a hand-over without a push', async (t) => {
  const target = await harness(t, { commits: [false], selfCommit: 'implementer' });
  expect((await target.run()).outcome).toBe('needs-human');
  expect(target.pushed).toStrictEqual([]);
  expect(target.landed).toStrictEqual([]);
});

const AGENT_FAILURE = 'the connection to the model was reset';

const HEAD_CHANGES = (['qa', 'implementer', 'reviewer', 'fixer'] as const).flatMap((role) => [
  { role, ending: 'returns', failure: undefined },
  { role, ending: 'then fails', failure: new Error(AGENT_FAILURE) },
]);

for (const { role, ending, failure } of HEAD_CHANGES) {
  test(`a user whose ${role} changes HEAD and ${ending} gets a hand-over with its commit and edits intact`, async (t) => {
    const { repo } = await clones();
    await git(repo.root, 'config', 'user.name', 't');
    await git(repo.root, 'config', 'user.email', 't@t');
    const target = await harness(t, { root: repo.root, verdicts: [changes('Fix the count.')] });
    useGit(target, async () => undefined);
    const { ports } = target.context;
    const runAgent = ports.runAgent;
    let worktree = '';
    let head = '';
    let status = '';
    let pushes = 0;
    ports.runAgent = async (log, request) => {
      const result = await runAgent(log, request);
      if (request.name !== role) {
        return result;
      }
      worktree = request.cwd;
      pushes = target.pushed.length;
      await writeFiles(worktree, { 'agent.txt': 'committed\n' });
      await git(worktree, 'add', '-A');
      await git(worktree, 'commit', '-qm', 'agent commit');
      head = await git(worktree, 'rev-parse', 'HEAD');
      await writeFiles(worktree, { 'agent.txt': 'staged\n' });
      await git(worktree, 'add', 'agent.txt');
      await writeFiles(worktree, { 'agent.txt': 'unstaged\n', 'untracked.txt': 'untracked\n' });
      status = await git(worktree, 'status', '--porcelain');
      if (failure !== undefined) {
        throw failure;
      }
      return result;
    };
    const report = await target.run();
    expect(report.outcome, report.reason).toBe('needs-human');
    expect(report.reason).toBe('agent changed HEAD');
    expect(target.labels.at(-1)?.label).toBe('status:needs-human');
    expect(target.comments.at(-1)?.includes(`The ${role} changed HEAD`)).toBeTruthy();
    if (failure !== undefined) {
      expect(target.comments.at(-1)).toContain(AGENT_FAILURE);
    }
    expect(target.pushed.length).toBe(pushes);
    expect(target.landed).toStrictEqual([]);
    expect(await git(worktree, 'rev-parse', 'HEAD')).toBe(head);
    expect(await git(worktree, 'status', '--porcelain')).toBe(status);
    expect(await git(worktree, 'show', ':agent.txt')).toBe('staged');
    expect(await readFile(join(worktree, 'agent.txt'), 'utf8')).toBe('unstaged\n');
    expect(await readFile(join(worktree, 'untracked.txt'), 'utf8')).toBe('untracked\n');
  });
}

for (const error of ['rate_limit', 'billing_error'] as const) {
  test(`a user whose implementer changes HEAD and then hits the account error ${error} sees the run get the account error with no hand-over`, async (t) => {
    const failure = new AccountError('implementer', error, 'You have hit your limit.');
    const target = await harness(t);
    const { ports } = target.context;
    const runAgent = ports.runAgent;
    let head = 0;
    ports.revision = async () => String(head);
    ports.runAgent = async (log, request) => {
      if (request.name !== 'implementer') {
        return runAgent(log, request);
      }
      head += 1;
      throw failure;
    };
    await expect(target.run()).rejects.toBe(failure);
    expect(target.labels.map(({ label }) => label)).not.toContain('status:needs-human');
    expect(target.pushed).toStrictEqual([]);
    expect(target.landed).toStrictEqual([]);
  });
}
