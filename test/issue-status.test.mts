import { expect, test } from 'vitest';
import { changes, harness } from './harness.mts';

test('a user whose issue the worker claims, reviews and lands sees the native status set to In progress after the in-progress label and to In review after the in-review label, and the issue closed with no further status call', async (t) => {
  const target = await harness(t);
  const order: string[] = [];
  const ports = target.context.ports;
  const { setLabel, setIssueStatus, closeIssue } = ports;
  ports.setLabel = async (repo, number, label, remove) => {
    order.push(`label ${label}`);
    return setLabel(repo, number, label, remove);
  };
  ports.setIssueStatus = async (repo, number, status) => {
    order.push(`status ${status}`);
    return setIssueStatus(repo, number, status);
  };
  ports.closeIssue = async (repo, number) => {
    order.push('close');
    return closeIssue(repo, number);
  };
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(order).toStrictEqual([
    'label status:in-progress',
    'status In progress',
    'label status:in-review',
    'status In review',
    'label status:done',
    'close',
  ]);
  expect(target.statuses).toStrictEqual([
    { number: 7, status: 'In progress' },
    { number: 7, status: 'In review' },
  ]);
});

test('a user whose native status calls fail sees each failure as an issue-status.fail event in the run log and the issue land with no hand-over', async (t) => {
  const target = await harness(t, { fail: 'setIssueStatus' });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.closed).toStrictEqual([7]);
  expect(target.labels.some(({ label }) => label === 'status:needs-human')).toBe(false);
  expect(
    target.events
      .filter((record) => record.kind === 'issue-status.fail')
      .map((record) => [record.issue, record.status, record.error]),
  ).toStrictEqual([
    [7, 'In progress', 'the port broke'],
    [7, 'In review', 'the port broke'],
  ]);
});

test('a user whose issue the worker hands over sees the needs-human label and no native status call for the hand-over', async (t) => {
  const target = await harness(t, {
    config: { maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 1 },
    verdicts: [changes('The count is wrong.')],
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(target.labels.at(-1)?.label).toBe('status:needs-human');
  expect(target.statuses.map(({ status }) => status)).toStrictEqual(['In progress', 'In review']);
});
