import assert from 'node:assert/strict';
import { hostname } from 'node:os';
import { test } from 'node:test';
import { harness, ISSUE, roles, runLoop, SAVED } from './harness.mts';

const LOCAL = `MACHINE:${hostname().toUpperCase()}`;
const FOREIGN = `machine:${hostname().toLowerCase()}-other`;

for (const source of ['search', 'fresh read'] as const) {
  test(`the worker silently leaves a ready issue untouched when its ${source} shows a foreign machine label`, async (t) => {
    const labels = [...ISSUE.labels, FOREIGN];
    const target = await harness(t, {
      open: [source === 'search' ? { ...ISSUE, labels } : ISSUE],
      viewedLabels: labels,
    });
    assert.deepEqual(await runLoop(target), []);
    assert.deepEqual(target.labels, []);
    assert.deepEqual(target.machines, []);
    assert.deepEqual(roles(target), []);
    assert.deepEqual(
      target.events.filter((record) => record.issue === ISSUE.number),
      [],
    );
  });
}

test('the worker leaves an answered hand-over untouched when another machine owns it', async (t) => {
  const issue = { ...ISSUE, labels: [...ISSUE.labels, 'status:needs-human', FOREIGN] };
  const target = await harness(t, {
    open: [issue],
    saved: { ...SAVED, handedOver: true },
    thread: [
      { author: 'maintainer', body: '### next-issue · Hand-over: needs help' },
      { author: 'maintainer', body: 'Ready, take it.' },
    ],
  });
  assert.deepEqual(await runLoop(target), []);
  assert.deepEqual(target.labels, []);
  assert.deepEqual(roles(target), []);
});

test('the owning worker resumes a tagged issue and closes it after its saved checks pass', async (t) => {
  const issue = { ...ISSUE, labels: ['status:in-review', LOCAL] };
  const target = await harness(t, {
    open: [issue],
    saved: { ...SAVED, landed: ['0'] },
  });
  assert.deepEqual(
    (await runLoop(target)).map((report) => report.outcome),
    ['done'],
  );
  assert.deepEqual(target.baseWaits, ['0']);
  assert.deepEqual(target.closed, [ISSUE.number]);
  assert.deepEqual(roles(target), []);
});

test('a user whose issue the worker claims sees the machine label set once at the claim, after the in-progress label and before the native status', async (t) => {
  const target = await harness(t, { open: [ISSUE] });
  const order: string[] = [];
  const ports = target.context.ports;
  const { setLabel, setMachineLabel, setIssueStatus, closeIssue } = ports;
  ports.setLabel = async (repo, number, label, remove) => {
    order.push(`label ${label}`);
    return setLabel(repo, number, label, remove);
  };
  ports.setMachineLabel = async (repo, number) => {
    order.push('machine');
    return setMachineLabel(repo, number);
  };
  ports.setIssueStatus = async (repo, number, status) => {
    order.push(`status ${status}`);
    return setIssueStatus(repo, number, status);
  };
  ports.closeIssue = async (repo, number) => {
    order.push('close');
    return closeIssue(repo, number);
  };
  assert.deepEqual(
    (await runLoop(target)).map((report) => report.outcome),
    ['done'],
  );
  assert.deepEqual(order, [
    'label status:in-progress',
    'machine',
    'status In progress',
    'label status:in-review',
    'status In review',
    'label status:done',
    'close',
  ]);
  assert.deepEqual(target.machines, [7]);
});
