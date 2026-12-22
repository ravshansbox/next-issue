import { expect, test } from 'vitest';
import { harness, ISSUE, roles, SAVED } from './harness.mts';

test('the worker does nothing with a skipped issue', async (t) => {
  const target = await harness(t, { issue: { ...ISSUE, labels: [] } });
  const report = await target.run();
  expect(report.outcome).toBe('skipped');
  expect(target.labels).toStrictEqual([]);
  expect(roles(target)).toStrictEqual([]);
});

for (const label of ['status:blocked', 'status:done', 'status:needs-human']) {
  test(`the worker leaves a listed issue untouched when the fresh read shows ${label}`, async (t) => {
    const target = await harness(t, { viewedLabels: ['status:todo', label] });
    const report = await target.run();
    expect(report.outcome).toBe('skipped');
    expect(target.labels).toStrictEqual([]);
    expect(target.comments).toStrictEqual([]);
    expect(target.closed).toStrictEqual([]);
    expect(roles(target)).toStrictEqual([]);
  });
}

for (const viewedLabels of [
  [],
  ['status:todo', 'status:in-progress'],
  ['status:todo', 'status:in-review'],
]) {
  test(`the worker leaves a new issue untouched when the fresh read shows labels ${viewedLabels.join(',') || 'none'}`, async (t) => {
    const target = await harness(t, { viewedLabels });
    const report = await target.run();
    expect(report.outcome).toBe('skipped');
    expect(target.labels).toStrictEqual([]);
    expect(roles(target)).toStrictEqual([]);
  });
}

test('a writer who answers a waiting issue gets it claimed after one read of its thread before the claim', async (t) => {
  const target = await harness(t, {
    issue: { ...ISSUE, labels: ['status:todo', 'status:needs-human'] },
    thread: [
      { author: 'bot', body: '### next-issue · Hand-over: needs help\n\nNo fix commit.' },
      { author: 'owner', body: 'Ready, take it.' },
    ],
    writers: ['owner', 'bot'],
  });
  let readsBeforeClaim: number | undefined;
  target.context.ports.setLabel = async () => {
    readsBeforeClaim ??= target.threads.length;
  };
  await target.run();
  expect(readsBeforeClaim).toBe(1);
});

test('the worker leaves an issue with an open blocker waiting without a claim', async (t) => {
  const target = await harness(t, { blockers: ['#3', 'acme/other#9'] });
  const report = await target.run();
  expect(report.outcome).toBe('skipped');
  expect(target.labels).toStrictEqual([]);
  expect(roles(target)).toStrictEqual([]);
  expect(target.context.recorder.summary().counts['issue.skip']).toBe(1);
});

test('the worker carries on with a saved issue although a blocker is open', async (t) => {
  const target = await harness(t, {
    issue: { ...ISSUE, labels: ['status:in-progress'] },
    saved: SAVED,
    blockers: ['#3'],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual(['reviewer']);
});

test('the worker reports an error without a claim when the blocker read fails', async (t) => {
  const target = await harness(t, { fail: 'openBlockers' });
  const report = await target.run();
  expect(report.outcome).toBe('error');
  expect(report.reason!).toMatch(/the port broke/);
  expect(target.labels).toStrictEqual([]);
  expect(roles(target)).toStrictEqual([]);
});

test('the worker reports an error without a claim when the comments of a needs-human issue cannot be read', async (t) => {
  const target = await harness(t, {
    issue: { ...ISSUE, labels: ['status:needs-human'] },
    fail: 'threadComments',
  });
  const report = await target.run();
  expect(report.outcome).toBe('error');
  expect(report.reason!).toMatch(/the port broke/);
  expect(target.labels).toStrictEqual([]);
  expect(roles(target)).toStrictEqual([]);
});

test('a user whose issue holds the ready label in another case sees it claimed and handled', async (t) => {
  const target = await harness(t, { issue: { ...ISSUE, labels: ['Status:Todo'] } });
  const report = await target.run();
  expect(report.outcome).toBe('done');
});

test('a user whose issue holds a stop or in-flight label in another case sees it skipped', async (t) => {
  for (const label of [
    'Status:Done',
    'Status:Blocked',
    'Status:Needs-Human',
    'Status:In-Progress',
    'Status:In-Review',
  ]) {
    const target = await harness(t, { issue: { ...ISSUE, labels: ['status:todo', label] } });
    const report = await target.run();
    expect(report.outcome, label).toBe('skipped');
    expect(roles(target), label).toStrictEqual([]);
  }
});
