import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readState, writeState } from '../src/shared/state.mts';
import { APPROVE, harness, ISSUE, roles, SAVED } from './harness.mts';

type Target = Awaited<ReturnType<typeof harness>>;

function doneLabelFails(target: Target): void {
  const setLabel = target.context.ports.setLabel;
  target.context.ports.setLabel = async (repo, number, label, remove) => {
    if (label === 'status:done') {
      throw new Error('gh: HTTP 502');
    }
    return setLabel(repo, number, label, remove);
  };
}

async function handedOverWhileClosing(t: Parameters<typeof harness>[0]): Promise<string> {
  const first = await harness(t, { verdicts: [APPROVE, APPROVE] });
  doneLabelFails(first);
  assert.equal((await first.run()).outcome, 'error');
  assert.deepEqual(first.closed, []);
  assert.equal((await first.state())?.handedOver, true);
  return first.context.repo.root;
}

test('a user whose closing issue is handed over after its done label fails, answered and stopped on resume gets the next run to resume the issue instead of closing it as done', async (t) => {
  const root = await handedOverWhileClosing(t);
  const resumed = await harness(t, {
    root,
    issue: { ...ISSUE, labels: [] },
    baseChecks: ['fail'],
    rerunDone: ['2'],
    stopNowDuring: 'fixer',
  });
  assert.equal((await resumed.run()).outcome, 'stopped');
  assert.equal((await resumed.state())?.closing, undefined);
  const next = await harness(t, {
    root,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    baseChecks: ['fail'],
    rerunDone: ['2'],
    stopNowDuring: 'fixer',
  });
  assert.equal((await next.run()).outcome, 'stopped');
  assert.deepEqual(roles(next), ['fixer']);
  assert.deepEqual(next.closed, []);
  assert.ok(!next.labels.some((entry) => entry.label === 'status:done'));
});

async function rewrite(
  root: string,
  change: (state: NonNullable<Awaited<ReturnType<typeof readState>>>) => object,
): Promise<void> {
  const repo = { owner: 'acme', name: 'tool', root };
  const state = await readState(repo, ISSUE.number);
  assert.ok(state !== undefined);
  await writeState(repo, { ...state, ...change(state) });
}

test('a maintainer who answers a hand-over after a failed close sees the new commit announced when the issue closes', async (t) => {
  const first = await harness(t, { fail: 'closeIssue' });
  assert.equal((await first.run()).outcome, 'error');
  assert.deepEqual(first.closed, []);
  const heading = '### next-issue · Worker: landed';
  assert.ok(first.comments.some((body) => body.startsWith(heading) && body.includes('/commit/2)')));

  const root = first.context.repo.root;
  await rewrite(root, () => ({ donePosted: true }));
  const resumed = await harness(t, {
    root,
    issue: { ...ISSUE, labels: ['status:todo', 'status:needs-human'] },
    head: 2,
    thread: [
      ...first.comments.map((body) => ({ author: 'maintainer', body })),
      { author: 'maintainer', body: 'Please fix the new CI failure and try again.' },
    ],
    baseChecks: ['fail', 'pass'],
    rerunDone: ['2'],
  });
  assert.equal((await resumed.run()).outcome, 'done');
  assert.deepEqual(resumed.landed, ['4']);
  assert.deepEqual(resumed.closed, [ISSUE.number]);
  const landedComments = resumed.comments.filter((body) => body.startsWith(heading));
  assert.equal(landedComments.length, 1, 'the new landing should post one comment');
  assert.match(landedComments[0]!, /\/commit\/4\)/);
});

test('a user whose closing issue was handed over by an older version that kept the closing mark, answered and stopped on resume gets the next run to resume the issue instead of closing it as done', async (t) => {
  const root = await handedOverWhileClosing(t);
  await rewrite(root, () => ({ closing: true }));
  const resumed = await harness(t, {
    root,
    issue: { ...ISSUE, labels: [] },
    baseChecks: ['fail'],
    rerunDone: ['2'],
    stopNowDuring: 'fixer',
  });
  assert.equal((await resumed.run()).outcome, 'stopped');
  assert.equal((await resumed.state())?.closing, undefined);
  const next = await harness(t, {
    root,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    baseChecks: ['fail'],
    rerunDone: ['2'],
    stopNowDuring: 'fixer',
  });
  assert.equal((await next.run()).outcome, 'stopped');
  assert.deepEqual(next.closed, []);
  assert.ok(!next.labels.some((entry) => entry.label === 'status:done'));
});

test('a user whose closing issue got its needs-human label but whose hand-over died before it was saved gets the issue left waiting for an answer instead of closed as done', async (t) => {
  const root = await handedOverWhileClosing(t);
  await rewrite(root, () => ({
    handedOver: undefined,
    closing: true,
    pendingHandOver: { reason: 'label error' },
  }));
  const next = await harness(t, { root, issue: { ...ISSUE, labels: ['status:needs-human'] } });
  const report = await next.run();
  assert.notEqual(report.outcome, 'done');
  assert.deepEqual(next.closed, []);
  assert.ok(!next.labels.some((entry) => entry.label === 'status:done'));
});

test('a user whose closing issue is handed over, answered and halted on resume with an unchecked commit on main gets no other issue landed by the next run', async (t) => {
  const root = await handedOverWhileClosing(t);
  const resumed = await harness(t, { root, issue: { ...ISSUE, labels: [] }, baseMoved: true });
  resumed.context.ports.waitForCiChecks = async () => {
    throw new Error('gh: API rate limit exceeded');
  };
  assert.equal((await resumed.run()).halt, true);
  assert.equal((await resumed.state())?.halted, true);
  const other = await harness(t, { root, issue: { ...ISSUE, number: 8 } });
  const blocked = await other.run();
  assert.equal(blocked.reason, 'base unchecked');
  assert.deepEqual(other.landed, []);
});

test('a user whose closing issue fails to set its done label and whose hand-over needs-human label edit fails gets the next run to resume the issue instead of closing it as done', async (t) => {
  const first = await harness(t, { verdicts: [APPROVE, APPROVE] });
  const setLabel = first.context.ports.setLabel;
  first.context.ports.setLabel = async (repo, number, label, remove) => {
    if (label === 'status:done' || label === 'status:needs-human') {
      throw new Error('gh: HTTP 502');
    }
    return setLabel(repo, number, label, remove);
  };
  assert.equal((await first.run()).outcome, 'error');
  assert.equal((await first.state())?.closing, undefined);
  assert.deepEqual(first.closed, []);
  assert.ok(!first.labels.some((entry) => entry.label === 'status:done'));
  const next = await harness(t, {
    root: first.context.repo.root,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    baseChecks: ['fail'],
    rerunDone: ['2'],
    stopNowDuring: 'fixer',
  });
  assert.equal((await next.run()).outcome, 'stopped');
  assert.deepEqual(roles(next), ['fixer']);
  assert.deepEqual(next.closed, []);
  assert.ok(!next.labels.some((entry) => entry.label === 'status:done'));
});

test('a user who stops a run between the hand-over state writes of a closing issue gets the next run to resume the issue instead of closing it as done', async (t) => {
  const first = await harness(t, {
    verdicts: [APPROVE, APPROVE],
    stopNowOnLabel: 'status:needs-human',
  });
  doneLabelFails(first);
  assert.equal((await first.run()).outcome, 'error');
  assert.equal((await first.state())?.closing, undefined);
  const next = await harness(t, {
    root: first.context.repo.root,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    baseChecks: ['fail'],
    rerunDone: ['2'],
    stopNowDuring: 'fixer',
  });
  assert.equal((await next.run()).outcome, 'stopped');
  assert.deepEqual(roles(next), ['fixer']);
  assert.deepEqual(next.closed, []);
  assert.ok(!next.labels.some((entry) => entry.label === 'status:done'));
});

test('a user whose closing comment was accepted before the worker crashed gets the next run to close the issue without a second closing comment', async (t) => {
  const body = '### next-issue · Worker: landed\n\n- [`2`](https://github.com/acme/tool/commit/2)';
  const target = await harness(t, {
    saved: { ...SAVED, phase: 'approved', closing: true, doneNote: body },
    thread: [{ author: 'github-actions', body }],
  });
  assert.equal((await target.run()).outcome, 'done');
  assert.deepEqual(target.closed, [7]);
  assert.deepEqual(target.issueNotes, []);
  assert.ok(target.labels.some((entry) => entry.label === 'status:done'));
});
