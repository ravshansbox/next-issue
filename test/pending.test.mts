import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate as settle } from 'node:timers/promises';
import { expect, test } from 'vitest';
import type { Issue } from '../src/shared/github.mts';
import { pendingIssueBatch, pendingIssues } from '../src/worker/pending.mts';
import { processIssue } from '../src/worker/pipeline.mts';
import { type IssueState, stateDir, writeState } from '../src/shared/state.mts';
import { statusText } from '../src/cli/switch-run.mts';
import { applyEvent, startProgress } from '../src/worker/progress.mts';
import { onOff } from '../src/worker/switch.mts';
import { watchIssues } from '../src/worker/watch.mts';
import { type Harness, harness, ISSUE, roles, runLoop, SAVED } from './harness.mts';
import { answerQueue, queued, queuedRange, queueLines } from './queue.mts';

const OLDER: Issue = { ...ISSUE, number: 3, createdAt: '2025-12-01T00:00:00Z' };
const LATER: Issue = { ...ISSUE, number: 9, createdAt: '2026-02-01T00:00:00Z' };
const LANDED: IssueState = { ...SAVED, landed: ['abc123'] };

test('a user with one open issue and two closed issues to resume sees an open count of one', async (t) => {
  const closed: Issue = { ...ISSUE, number: 8, createdAt: '2026-01-15T00:00:00Z' };
  const target = await harness(t, {
    saved: LANDED,
    open: [OLDER],
    closed: [ISSUE, closed],
  });
  await writeState(target.context.repo, { ...LANDED, issue: 8 });
  const issues = await pendingIssues(target.context);
  expect(issues.map((entry) => [entry.number, entry.closed === true])).toStrictEqual([
    [3, false],
    [7, true],
    [8, true],
  ]);
  const counts = target.events.filter((record) => record.kind === 'issues');
  expect(counts.map((record) => record.open)).toStrictEqual([1]);
});

test('a user whose open issues arrive out of order gets them oldest first', async (t) => {
  const target = await harness(t, { open: [LATER, OLDER] });
  const issues = await pendingIssues(target.context);
  expect(issues.map((entry) => entry.number)).toStrictEqual([3, 9]);
});

test('a user whose closed issue has a saved state with a landed change gets the run to drop that state with no revert', async (t) => {
  const target = await harness(t, {
    saved: LANDED,
    open: [],
    closed: [ISSUE],
  });
  const issues = await pendingIssues(target.context);
  const report = await processIssue(target.context, issues[0]!);
  expect(report.outcome).toBe('skipped');
  expect(await target.state()).toBe(undefined);
  expect(target.reverts).toStrictEqual([]);
  expect(target.landed).toStrictEqual([]);
});

test('a user whose closed issue has a corrupt state file gets it back in the list with an error that names the file', async (t) => {
  const target = await harness(t, { open: [], closed: [ISSUE] });
  const folder = stateDir(target.context.repo.root);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, '7.json'), '{ "issue": 7');
  const issues = await pendingIssues(target.context);
  expect(issues.map((entry) => entry.number)).toStrictEqual([7]);
  const unreadable = target.events.find((record) => record.kind === 'state.unreadable')!;
  expect(unreadable).toBeTruthy();
  expect(String(unreadable.error)).toMatch(/7\.json is not valid JSON/);
  const report = await processIssue(target.context, issues[0]!);
  expect(report.outcome).toBe('error');
  expect(report.reason!).toMatch(/7\.json is not valid JSON/);
  expect(roles(target)).toStrictEqual([]);
});

test('a user whose open issue has a saved state but lost its status label gets it back in the list', async (t) => {
  const target = await harness(t, {
    saved: SAVED,
    open: [],
    unlisted: [{ ...ISSUE, labels: [] }],
  });
  const issues = await pendingIssues(target.context);
  expect(issues.map((entry) => entry.number)).toStrictEqual([7]);
});

test('a user whose saved issue can no longer be read gets the other issues and a logged error for that issue', async (t) => {
  const target = await harness(t, {
    saved: SAVED,
    open: [LATER],
    fail: 'viewIssue',
  });
  const issues = await pendingIssues(target.context);
  expect(issues.map((entry) => entry.number)).toStrictEqual([9]);
  const unreadable = target.events.filter((record) => record.kind === 'issue.unreadable');
  expect(unreadable.map((record) => record.issue)).toStrictEqual([7]);
});

const WAITING = ['status:todo', 'status:needs-human'];

function waitingLine(target: Harness): string | undefined {
  return statusText('1.0.0', '1.0.0', target.events.reduce(applyEvent, startProgress()))
    .split('\n')
    .find((line) => line.startsWith('waiting for a person'));
}

function answerWaiting(target: Harness, waiting: () => Issue[]): void {
  target.context.ports.openIssues = async (_repo, _limit, labels) =>
    labels.includes('status:needs-human') ? waiting() : [OLDER];
}

test('a user with a ready label whose run reads two issues that wait for a person sees both in the status, oldest first', async (t) => {
  const target = await harness(t);
  answerWaiting(target, () => [
    { ...LATER, labels: WAITING },
    { ...ISSUE, labels: WAITING },
  ]);
  await pendingIssues(target.context);
  expect(waitingLine(target)).toBe('waiting for a person: #7, #9');
});

test('a user whose run reads no issue that waits for a person sees no waiting line in the status', async (t) => {
  const target = await harness(t, { open: [OLDER, LATER] });
  await pendingIssues(target.context);
  expect(waitingLine(target)).toBe(undefined);
});

test('a user who answers one waiting issue and closes the other sees them leave the status after the next read of the open issues', async (t) => {
  const target = await harness(t);
  let waiting: Issue[] = [
    { ...ISSUE, labels: WAITING },
    { ...LATER, labels: WAITING },
  ];
  answerWaiting(target, () => waiting);
  await pendingIssues(target.context);
  expect(waitingLine(target)).toBe('waiting for a person: #7, #9');
  waiting = [{ ...LATER, labels: WAITING }];
  await pendingIssues(target.context);
  expect(waitingLine(target)).toBe('waiting for a person: #9');
  waiting = [];
  await pendingIssues(target.context);
  expect(waitingLine(target)).toBe(undefined);
});

test('a user with no ready label sees every open needs-human issue in the status, and none that also holds the skip label', async (t) => {
  const target = await harness(t, {
    open: [
      { ...LATER, labels: ['status:needs-human'] },
      { ...ISSUE, labels: ['Status:Needs-Human'] },
      { ...OLDER, labels: [] },
      { ...ISSUE, number: 11, labels: ['status:needs-human', 'status:blocked'] },
    ],
  });
  target.context.config.labels.ready = '';
  await pendingIssues(target.context);
  expect(waitingLine(target)).toBe('waiting for a person: #7, #9');
});

test('a user whose handed-over issue lost its ready label still sees it in the status, and no longer once a person closed it', async (t) => {
  const handedOver: Issue = { ...ISSUE, labels: ['status:needs-human'] };
  const open = await harness(t, { saved: SAVED, open: [], unlisted: [handedOver] });
  await pendingIssues(open.context);
  expect(waitingLine(open)).toBe('waiting for a person: #7');
  const closed = await harness(t, { saved: SAVED, open: [], closed: [handedOver] });
  await pendingIssues(closed.context);
  expect(waitingLine(closed)).toBe(undefined);
});

const IDLE = 'issues: none, looking for one';

async function showsQueue(target: Harness, lines: string[]): Promise<void> {
  await expect.poll(() => queueLines(target)).toStrictEqual([...lines, IDLE]);
}

function blockedBy(target: Harness, blockers: Record<number, string[]>): number[] {
  const asked: number[] = [];
  target.context.ports.openBlockers = async (_repo, issue) => {
    asked.push(issue);
    return blockers[issue] ?? ['#1'];
  };
  return asked;
}

function held(): { promise: Promise<void>; release: () => void } {
  let release = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

test('a user with waiting, pending and blocked issues sees the pending line before the blocked line, oldest first with the open blockers', async (t) => {
  const target = await harness(t);
  answerQueue(target, {
    waiting: [queued(2, WAITING)],
    pending: [queued(1162), queued(1160)],
    blocked: [queued(1163), queued(1161)],
  });
  blockedBy(target, { 1161: ['#1160'], 1163: ['#1140', 'other/repo#1158'] });
  await pendingIssues(target.context);
  await showsQueue(target, [
    'waiting for a person: #2',
    'pending: #1160, #1162',
    'blocked: #1161 (by #1160), #1163 (by #1140, other/repo#1158)',
  ]);
});

test('a user with no ready issue sees neither a pending nor a blocked line, and one kind alone gets only its own line', async (t) => {
  const target = await harness(t, { blockers: ['#1'] });
  const queue = { pending: [] as Issue[], blocked: [] as Issue[] };
  answerQueue(target, queue);
  await pendingIssues(target.context);
  await showsQueue(target, []);
  queue.pending = [queued(3)];
  await pendingIssues(target.context);
  await showsQueue(target, ['pending: #3']);
  queue.pending = [];
  queue.blocked = [queued(9)];
  await pendingIssues(target.context);
  await showsQueue(target, ['blocked: #9 (by #1)']);
});

test('a user with more than five pending and blocked issues sees the oldest four of each and the number left out, and the run reads only five blockers', async (t) => {
  const target = await harness(t);
  answerQueue(target, { pending: queuedRange(1, 17), blocked: queuedRange(21, 28) });
  const asked = blockedBy(target, {});
  await pendingIssues(target.context);
  await showsQueue(target, [
    'pending: #1, #2, #3, #4, 13 more',
    'blocked: #21 (by #1), #22 (by #1), #23 (by #1), #24 (by #1), 4 more',
  ]);
  expect(asked.toSorted()).toStrictEqual([21, 22, 23, 24, 25]);
});

test('a user with six pending and six blocked issues sees the oldest four of each and two left out', async (t) => {
  const target = await harness(t, { blockers: ['#1'] });
  answerQueue(target, { pending: queuedRange(1, 6), blocked: queuedRange(21, 26) });
  await pendingIssues(target.context);
  await showsQueue(target, [
    'pending: #1, #2, #3, #4, 2 more',
    'blocked: #21 (by #1), #22 (by #1), #23 (by #1), #24 (by #1), 2 more',
  ]);
});

test('a user with exactly five pending and five blocked issues sees all of them with the open blockers and no left-out count', async (t) => {
  const target = await harness(t, { blockers: ['#1'] });
  answerQueue(target, { pending: queuedRange(1, 5), blocked: queuedRange(21, 25) });
  await pendingIssues(target.context);
  await showsQueue(target, [
    'pending: #1, #2, #3, #4, #5',
    'blocked: #21 (by #1), #22 (by #1), #23 (by #1), #24 (by #1), #25 (by #1)',
  ]);
});

test('a user whose pending search reached the issue limit sees the number left out as a minimum on that line only', async (t) => {
  const target = await harness(t, { blockers: ['#1'] });
  answerQueue(target, { pending: queuedRange(1, 120), blocked: queuedRange(201, 207) });
  await pendingIssues(target.context);
  await showsQueue(target, [
    'pending: #1, #2, #3, #4, 96+ more',
    'blocked: #201 (by #1), #202 (by #1), #203 (by #1), #204 (by #1), 3 more',
  ]);
});

test('a user whose blocked search reached the issue limit sees the number left out as a minimum on that line only', async (t) => {
  const target = await harness(t, { blockers: ['#1'] });
  target.context.config.issueLimit = 8;
  answerQueue(target, { pending: queuedRange(1, 7), blocked: queuedRange(21, 40) });
  await pendingIssues(target.context);
  await showsQueue(target, [
    'pending: #1, #2, #3, #4, 3 more',
    'blocked: #21 (by #1), #22 (by #1), #23 (by #1), #24 (by #1), 4+ more',
  ]);
});

test('a user with at most five issues on a line sees no left-out count although the search reached the issue limit', async (t) => {
  const target = await harness(t, { blockers: ['#1'] });
  target.context.config.issueLimit = 5;
  answerQueue(target, { pending: queuedRange(1, 5), blocked: queuedRange(21, 22) });
  await pendingIssues(target.context);
  await showsQueue(target, ['pending: #1, #2, #3, #4, #5', 'blocked: #21 (by #1), #22 (by #1)']);
});

test('a user whose run starts a pending and a blocked issue no longer sees them, also after they end and after a read that follows a hunt', async (t) => {
  const target = await harness(t, { blockers: ['#1'] });
  answerQueue(target, { pending: [queued(3), queued(4)], blocked: [queued(9), queued(11)] });
  await pendingIssues(target.context);
  await showsQueue(target, ['pending: #3, #4', 'blocked: #9 (by #1), #11 (by #1)']);
  const { recorder } = target.context;
  recorder.event('issue.start', { issue: 3 });
  recorder.event('issue.start', { issue: 9 });
  const running = ['issues:'];
  const lines = () => queueLines(target);
  await expect.poll(lines).toStrictEqual(['pending: #4', 'blocked: #11 (by #1)', ...running]);
  await pendingIssues(target.context);
  await expect.poll(lines).toStrictEqual(['pending: #4', 'blocked: #11 (by #1)', ...running]);
  recorder.event('issue.end', { issue: 3 });
  recorder.event('issue.end', { issue: 9 });
  await showsQueue(target, ['pending: #4', 'blocked: #11 (by #1)']);
});

test('a user whose run starts a blocked issue while its blockers are read does not see it come back', async (t) => {
  const target = await harness(t);
  answerQueue(target, { blocked: [queued(9), queued(11)] });
  const read = held();
  target.context.ports.openBlockers = async () => {
    await read.promise;
    return ['#1'];
  };
  await pendingIssues(target.context);
  target.context.recorder.event('issue.start', { issue: 9 });
  target.context.recorder.event('issue.end', { issue: 9 });
  read.release();
  await showsQueue(target, ['blocked: #11 (by #1)']);
});

test('a user sees neither a saved issue, an issue with a stop or status label, nor an issue of another machine on the two lines', async (t) => {
  const target = await harness(t, { saved: SAVED, blockers: ['#1'] });
  const { needsHuman, skip, done, inProgress, inReview } = target.context.config.labels;
  const hidden = [needsHuman, skip, done, inProgress, inReview, 'machine:elsewhere'].map(
    (label, index) => queued(20 + index, [...ISSUE.labels, label]),
  );
  answerQueue(target, {
    pending: [queued(3), queued(7), ...hidden],
    blocked: [queued(9), ...hidden.map((issue) => ({ ...issue, number: issue.number + 20 }))],
  });
  await pendingIssues(target.context);
  await showsQueue(target, ['pending: #3', 'blocked: #9 (by #1)']);
});

test('a user with an empty ready label sees open issues without a ready label on the two lines', async (t) => {
  const target = await harness(t, { blockers: ['#1'] });
  target.context.config.labels.ready = '';
  answerQueue(target, { pending: [queued(3, [])], blocked: [queued(9, [])] });
  await pendingIssues(target.context);
  await showsQueue(target, ['pending: #3', 'blocked: #9 (by #1)']);
});

test('a user whose blocker read fails or returns no blocker sees those issue numbers without brackets, and the run goes on', async (t) => {
  const target = await harness(t);
  answerQueue(target, { blocked: [queued(3), queued(9), queued(11)] });
  target.context.ports.openBlockers = async (_repo, issue) => {
    if (issue === 3) {
      throw new Error('gh: HTTP 500');
    }
    return issue === 9 ? [] : ['#1'];
  };
  const issues = await pendingIssues(target.context);
  expect(issues.map((issue) => issue.number)).toStrictEqual([3, 9, 11]);
  await showsQueue(target, ['blocked: #3, #9, #11 (by #1)']);
  expect(target.events.filter((record) => record.kind === 'issue.error')).toStrictEqual([]);
});

test('a user whose read of the open issues fails keeps the lines of the last successful read, and sees none before the first one', async (t) => {
  const target = await harness(t, { blockers: ['#1'] });
  const fail = (): void => {
    target.context.ports.openIssues = async () => {
      throw new Error('gh: HTTP 500');
    };
  };
  fail();
  await expect(pendingIssues(target.context)).rejects.toThrow('HTTP 500');
  await showsQueue(target, []);
  answerQueue(target, { pending: [queued(3)], blocked: [queued(9)] });
  await pendingIssues(target.context);
  await showsQueue(target, ['pending: #3', 'blocked: #9 (by #1)']);
  fail();
  await expect(pendingIssues(target.context)).rejects.toThrow('HTTP 500');
  await showsQueue(target, ['pending: #3', 'blocked: #9 (by #1)']);
});

test('a user whose blocker read for the status has not finished sees the run claim the unblocked issue', async (t) => {
  const target = await harness(t);
  answerQueue(target, { pending: [ISSUE], blocked: [queued(9999)] });
  const read = held();
  const asked: number[] = [];
  target.context.ports.openBlockers = async (_repo, issue) => {
    if (issue !== 9999) {
      return [];
    }
    asked.push(issue);
    await read.promise;
    return ['#1'];
  };
  const implementer = held();
  const runAgent = target.context.ports.runAgent;
  target.context.ports.runAgent = async (recorder, request) => {
    const result = await runAgent(recorder, request);
    if (request.name === 'implementer') {
      await implementer.promise;
    }
    return result;
  };
  const run = runLoop(target, 1);
  await expect.poll(() => roles(target)).toContain('implementer');
  await expect.poll(() => asked).toStrictEqual([9999]);
  implementer.release();
  read.release();
  await run;
});

test('a user whose older blocker read finishes after a newer one still sees the blockers of the newer read', async (t) => {
  const target = await harness(t);
  answerQueue(target, { blocked: [queued(9)] });
  const older = held();
  target.context.ports.openBlockers = async () => {
    await older.promise;
    return ['#1'];
  };
  await pendingIssues(target.context);
  target.context.ports.openBlockers = async () => ['#2'];
  await pendingIssues(target.context);
  await showsQueue(target, ['blocked: #9 (by #2)']);
  older.release();
  await settle();
  await showsQueue(target, ['blocked: #9 (by #2)']);
});

test('a user with a running issue sees the blockers of all five blocked issues shown after a hunt', async (t) => {
  const target = await harness(t);
  const queue = { pending: [queued(1)], blocked: [] as Issue[] };
  answerQueue(target, queue);
  blockedBy(target, {});
  const implementing = held();
  const hunting = onOff(false);
  let stopped = false;
  const watch = watchIssues({
    issues: (running) => pendingIssueBatch(target.context, running),
    process: async (issue) => {
      target.context.recorder.event('issue.start', { issue: issue.number });
      await implementing.promise;
      return { issue: issue.number, outcome: 'done', ciFixes: 0, reviewRounds: 0, ms: 0 };
    },
    stop: () => stopped,
    wait: async () => false,
    passEnd: async () => undefined,
    unreadable: () => undefined,
    unavailable: () => undefined,
    agentCalls: () => 0,
    hunting,
    hunter: {
      cap: 1,
      ready: async () => [],
      hunt: async () => {
        queue.pending = [];
        queue.blocked = queuedRange(1, 6);
        return true;
      },
      wait: (_minutes, signal) =>
        new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true })),
    },
  });
  await expect.poll(() => queueLines(target)).toContain('issues:');
  hunting.set(true);
  await expect
    .poll(() => queueLines(target))
    .toStrictEqual([
      'blocked: #2 (by #1), #3 (by #1), #4 (by #1), #5 (by #1), #6 (by #1)',
      'issues:',
    ]);
  stopped = true;
  implementing.release();
  await watch;
});
