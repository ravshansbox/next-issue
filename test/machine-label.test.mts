import assert from 'node:assert/strict';
import { test } from 'node:test';
import { harness } from './harness.mts';

test('a user whose issue the worker claims sees the machine label set once at the claim, after the in-progress label and before the native status', async (t) => {
  const target = await harness(t);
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
  const report = await target.run();
  assert.equal(report.outcome, 'done');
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
