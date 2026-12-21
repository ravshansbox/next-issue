import { expect, test } from 'vitest';
import { pendingIssues } from '../src/worker/pending.mts';
import { processIssue } from '../src/worker/pipeline.mts';
import { APPROVE, changes, harness, ISSUE } from './harness.mts';
import type { IssueReport } from '../src/shared/summary.mts';

test('the worker pushes the issue branch after the implementer commit and after the squash, then deletes the remote branch once the issue lands', async (t) => {
  const target = await harness(t);
  expect((await target.run()).outcome).toBe('done');
  expect(target.pushed.map(({ branch, head }) => ({ branch, head }))).toStrictEqual([
    { branch: '7', head: '1' },
    { branch: '7', head: '2' },
  ]);
  expect(target.remoteDeleted).toStrictEqual(['7']);
});

test('the worker leases each branch push against the commit it last pushed, saved in the state file across a resume', async (t) => {
  const first = await harness(t, { stopNowDuring: 'reviewer' });
  expect((await first.run()).outcome).toBe('stopped');
  expect(first.pushed).toStrictEqual([{ branch: '7', head: '1', expected: '' }]);
  expect((await first.state())?.branchHead).toBe('1');
  const resumed = await harness(t, { saved: await first.state(), remoteHead: '1' });
  expect((await resumed.run()).outcome).toBe('done');
  expect(resumed.pushed.map((push) => push.expected)).toStrictEqual(['1']);
});

test('the worker pushes the issue branch after the commit of a review fixer', async (t) => {
  const target = await harness(t, { verdicts: [changes('The count is wrong.'), APPROVE] });
  expect((await target.run()).outcome).toBe('done');
  expect(target.pushed.map((push) => push.head)).toStrictEqual(['1', '2', '3']);
});

test('the worker pushes the issue branch after it commits the merge of the base', async (t) => {
  const target = await harness(t, { merges: [[]] });
  expect((await target.run()).outcome).toBe('done');
  expect(target.pushed.map((push) => push.head)).toStrictEqual(['1', '2', '3']);
});

test('a worker whose branch push fails logs the failure and still lands the issue', async (t) => {
  const target = await harness(t, { branchPushFails: 'remote: permission denied' });
  expect((await target.run()).outcome).toBe('done');
  expect(target.landed).toStrictEqual(['2']);
  const failures = target.events.filter((record) => record.kind === 'branch.push-fail');
  expect(failures.length).toBe(2);
  expect(failures[0]!.branch).toBe('7');
  expect(failures[0]!.error).toBe('remote: permission denied');
});

test('a worker that hands an issue over keeps its remote branch', async (t) => {
  const target = await harness(t, { verdicts: [changes('Wrong.'), changes('Still wrong.')] });
  target.context.config.maxReviewRounds = 1;
  expect((await target.run()).outcome).toBe('needs-human');
  expect(target.remoteDeleted).toStrictEqual([]);
});

test('a worker whose issue fails with an error keeps its remote branch', async (t) => {
  const target = await harness(t, { fail: 'diff' });
  expect((await target.run()).outcome).toBe('error');
  expect(target.remoteDeleted).toStrictEqual([]);
});

test('a person who closes an issue keeps its remote branch when the worker drops the issue', async (t) => {
  const first = await harness(t, { commits: [false] });
  expect((await first.run()).outcome).toBe('needs-human');
  const target = await harness(t, {
    saved: await first.state(),
    open: [],
    closed: [{ ...ISSUE, labels: ['status:needs-human'] }],
    disputes: ['7-dispute-1'],
  });
  const reports: IssueReport[] = [];
  for (const issue of await pendingIssues(target.context)) {
    reports.push(await processIssue(target.context, issue));
  }
  expect(reports.every((report) => report.outcome === 'skipped')).toBeTruthy();
  expect(target.remoteDeleted).toStrictEqual([]);
});

test('a fixer that disputes and leaves a change gets no dispute branch pushed', async (t) => {
  const target = await harness(t, {
    fixerWrites: true,
    verdicts: [changes('The count is wrong.'), APPROVE],
    fixerText: ['unrelated: the count follows the convention'],
  });
  expect((await target.run()).outcome).toBe('needs-human');
  expect(target.asides.length).toBe(1);
  expect(target.pushed.every((push) => push.branch === '7')).toBeTruthy();
});
