import { expect, test } from 'vitest';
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
  expect((await first.run()).outcome).toBe('error');
  expect(first.closed).toStrictEqual([]);
  expect((await first.state())?.handedOver).toBe(true);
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
  expect((await resumed.run()).outcome).toBe('stopped');
  expect((await resumed.state())?.closing).toBe(undefined);
  const next = await harness(t, {
    root,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    baseChecks: ['fail'],
    rerunDone: ['2'],
    stopNowDuring: 'fixer',
  });
  expect((await next.run()).outcome).toBe('stopped');
  expect(roles(next)).toStrictEqual(['fixer']);
  expect(next.closed).toStrictEqual([]);
  expect(!next.labels.some((entry) => entry.label === 'status:done')).toBeTruthy();
});

async function rewrite(
  root: string,
  change: (state: NonNullable<Awaited<ReturnType<typeof readState>>>) => object,
): Promise<void> {
  const repo = { owner: 'acme', name: 'tool', root };
  const state = (await readState(repo, ISSUE.number))!;
  expect(state !== undefined).toBeTruthy();
  await writeState(repo, { ...state!, ...change(state!) });
}

test('a maintainer who answers a hand-over after a failed close sees the new commit announced when the issue closes', async (t) => {
  const first = await harness(t, { fail: 'closeIssue' });
  expect((await first.run()).outcome).toBe('error');
  expect(first.closed).toStrictEqual([]);
  const heading = '### next-issue · Worker: landed';
  expect(
    first.comments.some((body) => body.startsWith(heading) && body.includes('/commit/2)')),
  ).toBeTruthy();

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
  expect((await resumed.run()).outcome).toBe('done');
  expect(resumed.landed).toStrictEqual(['4']);
  expect(resumed.closed).toStrictEqual([ISSUE.number]);
  const landedComments = resumed.comments.filter((body) => body.startsWith(heading));
  expect(landedComments.length, 'the new landing should post one comment').toBe(1);
  expect(landedComments[0]!).toMatch(/\/commit\/4\)/);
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
  expect((await resumed.run()).outcome).toBe('stopped');
  expect((await resumed.state())?.closing).toBe(undefined);
  const next = await harness(t, {
    root,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    baseChecks: ['fail'],
    rerunDone: ['2'],
    stopNowDuring: 'fixer',
  });
  expect((await next.run()).outcome).toBe('stopped');
  expect(next.closed).toStrictEqual([]);
  expect(!next.labels.some((entry) => entry.label === 'status:done')).toBeTruthy();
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
  expect(report.outcome).not.toBe('done');
  expect(next.closed).toStrictEqual([]);
  expect(!next.labels.some((entry) => entry.label === 'status:done')).toBeTruthy();
});

test('a user whose closing issue is handed over, answered and halted on resume with an unchecked commit on main gets no other issue landed by the next run', async (t) => {
  const root = await handedOverWhileClosing(t);
  const resumed = await harness(t, { root, issue: { ...ISSUE, labels: [] }, baseMoved: true });
  resumed.context.ports.waitForCiChecks = async () => {
    throw new Error('gh: API rate limit exceeded');
  };
  expect((await resumed.run()).halt).toBe(true);
  expect((await resumed.state())?.halted).toBe(true);
  const other = await harness(t, { root, issue: { ...ISSUE, number: 8 } });
  const blocked = await other.run();
  expect(blocked.reason).toBe('base unchecked');
  expect(other.landed).toStrictEqual([]);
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
  expect((await first.run()).outcome).toBe('error');
  expect((await first.state())?.closing).toBe(undefined);
  expect(first.closed).toStrictEqual([]);
  expect(!first.labels.some((entry) => entry.label === 'status:done')).toBeTruthy();
  const next = await harness(t, {
    root: first.context.repo.root,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    baseChecks: ['fail'],
    rerunDone: ['2'],
    stopNowDuring: 'fixer',
  });
  expect((await next.run()).outcome).toBe('stopped');
  expect(roles(next)).toStrictEqual(['fixer']);
  expect(next.closed).toStrictEqual([]);
  expect(!next.labels.some((entry) => entry.label === 'status:done')).toBeTruthy();
});

test('a user who stops a run between the hand-over state writes of a closing issue gets the next run to resume the issue instead of closing it as done', async (t) => {
  const first = await harness(t, {
    verdicts: [APPROVE, APPROVE],
    stopNowOnLabel: 'status:needs-human',
  });
  doneLabelFails(first);
  expect((await first.run()).outcome).toBe('error');
  expect((await first.state())?.closing).toBe(undefined);
  const next = await harness(t, {
    root: first.context.repo.root,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    baseChecks: ['fail'],
    rerunDone: ['2'],
    stopNowDuring: 'fixer',
  });
  expect((await next.run()).outcome).toBe('stopped');
  expect(roles(next)).toStrictEqual(['fixer']);
  expect(next.closed).toStrictEqual([]);
  expect(!next.labels.some((entry) => entry.label === 'status:done')).toBeTruthy();
});

test('a user whose closing comment was accepted before the worker crashed gets the next run to close the issue without a second closing comment', async (t) => {
  const body = '### next-issue · Worker: landed\n\n- [`2`](https://github.com/acme/tool/commit/2)';
  const target = await harness(t, {
    saved: { ...SAVED, phase: 'approved', closing: true, doneNote: body },
    thread: [{ author: 'github-actions', body }],
  });
  expect((await target.run()).outcome).toBe('done');
  expect(target.closed).toStrictEqual([7]);
  expect(target.issueNotes).toStrictEqual([]);
  expect(target.labels.some((entry) => entry.label === 'status:done')).toBeTruthy();
});
