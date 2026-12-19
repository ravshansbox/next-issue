import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { processIssue } from '../src/worker/pipeline.mts';
import { clones, git } from './clones.mts';
import { changes, harness, ISSUE, roles } from './harness.mts';
import { useGit, writeFiles } from './real-git.mts';

test('the worker implements, reviews and finishes a clean issue', async (t) => {
  const target = await harness(t);
  const report = await target.run();
  assert.equal(report.outcome, 'done');
  assert.equal(report.reason, undefined);
  assert.equal(report.reviewRounds, 1);
  assert.equal(report.ciFixes, 0);
  assert.deepEqual(roles(target), ['implementer', 'reviewer']);
  assert.ok(target.pushed.some(({ head }) => head === '1'));
  assert.deepEqual(target.landed, ['2']);
  assert.deepEqual(target.closed, [7]);
  assert.equal(await target.state(), undefined);
  assert.deepEqual(target.deleted, ['7']);
  assert.match(target.comments[1]!, /Review: approved/);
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
  assert.deepEqual(target.branches.toSorted(), ['7', '8']);
  assert.equal(most, 1);
});

test('the worker logs a base that stays behind', async (t) => {
  const target = await harness(t, { baseUpdated: false });
  await target.run();
  assert.equal(target.context.recorder.summary().counts['base.behind'], 1);
});

test('the worker logs no base.behind event when it fast-forwards the base', async (t) => {
  const target = await harness(t);
  await target.run();
  assert.equal(target.context.recorder.summary().counts['base.behind'], undefined);
});

test('a user whose issue branch cannot be fast-forwarded to its remote branch finds a branch.behind event in the log', async (t) => {
  const target = await harness(t, { branchUpdated: false });
  await target.run();
  assert.equal(target.context.recorder.summary().counts['branch.behind'], 1);
});

test('the worker puts the status labels on the issue alone', async (t) => {
  const target = await harness(t);
  await target.run();
  assert.deepEqual(target.labels, [
    { number: 7, label: 'status:in-progress' },
    { number: 7, label: 'status:in-review' },
    { number: 7, label: 'status:done' },
  ]);
});

test('the worker reports an error and hands the issue over when a step throws', async (t) => {
  const target = await harness(t, { fail: 'pushToBase' });
  const report = await target.run();
  assert.equal(report.outcome, 'error');
  assert.match(report.reason!, /the port broke/);
  assert.equal(target.labels.at(-1)?.label, 'status:needs-human');
  assert.equal((await target.state())?.phase, 'approved');
});

test('the worker starts the worktree of a new issue from the base branch', async (t) => {
  const target = await harness(t);
  await target.run();
  assert.deepEqual(target.starts, [true]);
});

test('an implementer that leaves only its own commit gets a hand-over without a push', async (t) => {
  const target = await harness(t, { commits: [false], selfCommit: 'implementer' });
  assert.equal((await target.run()).outcome, 'needs-human');
  assert.deepEqual(target.pushed, []);
  assert.deepEqual(target.landed, []);
});

for (const role of ['implementer', 'reviewer', 'fixer'] as const) {
  test(`the ${role} that changes HEAD gets a hand-over with its commit and edits intact`, async (t) => {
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
      return result;
    };
    assert.equal((await target.run()).outcome, 'needs-human');
    assert.equal(target.labels.at(-1)?.label, 'status:needs-human');
    assert.ok(target.comments.at(-1)?.includes(`The ${role} changed HEAD`));
    assert.equal(target.pushed.length, pushes);
    assert.deepEqual(target.landed, []);
    assert.equal(await git(worktree, 'rev-parse', 'HEAD'), head);
    assert.equal(await git(worktree, 'status', '--porcelain'), status);
    assert.equal(await git(worktree, 'show', ':agent.txt'), 'staged');
    assert.equal(await readFile(join(worktree, 'agent.txt'), 'utf8'), 'unstaged\n');
    assert.equal(await readFile(join(worktree, 'untracked.txt'), 'utf8'), 'untracked\n');
  });
}
