import { createWriteStream } from 'node:fs';
import { join } from 'node:path';
import { expect, vi, type TestContext, test } from 'vitest';
import { Recorder } from '../src/worker/observe.mts';
import { fullDisk } from './full-disk.mts';
import { logRecords } from './log-records.mts';
import { tempDir } from './temp-dir.mts';

async function recorder(): Promise<Recorder> {
  return Recorder.create(await tempDir());
}

test('the run writes every event to the log file with the run id', async () => {
  const target = await recorder();
  target.record('run.start', { repo: 'acme/tool' });
  target.record('issues', { open: 2 });
  const records = await logRecords(target);
  expect(records.length).toBe(2);
  expect(records[0]!.kind).toBe('run.start');
  expect(records[0]!.repo).toBe('acme/tool');
  expect(records[0]!.runId).toBe(target.runId);
  expect(typeof records[0]!.ts).toBe('string');
});

test('the run adds the fields of a scope to every event under it', async () => {
  const target = await recorder();
  const issue = target.scope({ issue: 7 });
  const role = issue.scope({ role: 'fixer' });
  role.record('agent.start', {});
  target.record('run.end', {});
  const records = await logRecords(target);
  expect(records[0]!.issue).toBe(7);
  expect(records[0]!.role).toBe('fixer');
  expect(records[1]!.issue).toBe(undefined);
});

test('the run writes a start and an end with the time for each step', async () => {
  const target = await recorder();
  const result = await target.step('checks', { pr: 3 }, async () => 'pass');
  expect(result).toBe('pass');
  const records = await logRecords(target);
  expect(records.map((record) => record.kind)).toStrictEqual(['checks.start', 'checks.end']);
  expect(records[1]!.pr).toBe(3);
  expect(typeof records[1]!.ms).toBe('number');
});

test('the run writes an error event for a step that throws and passes the throw on', async () => {
  const target = await recorder();
  await expect(
    target.step('push', {}, async () => {
      throw new Error('no remote');
    }),
  ).rejects.toThrow(/no remote/);
  const records = await logRecords(target);
  expect(records[1]!.kind).toBe('push.error');
  expect(records[1]!.error).toBe('no remote');
});

test('the run summary counts the events and adds the tokens per role', async () => {
  const target = await recorder();
  const usage = { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, total: 18 };
  target.usage('implementer', usage, 100);
  target.usage('implementer', usage, 50);
  target.usage('reviewer', usage, 20);
  target.record('commit', {});
  const summary = target.summary();
  expect(summary.runId).toBe(target.runId);
  expect(summary.roles.implementer!.calls).toBe(2);
  expect(summary.roles.implementer!.total).toBe(36);
  expect(summary.roles.implementer!.ms).toBe(150);
  expect(summary.total.total).toBe(54);
  expect(summary.counts.usage).toBe(3);
  expect(summary.counts.commit).toBe(1);
  await target.close();
});

test('the run summary since an earlier one holds only the tokens and events after it', async () => {
  const target = await recorder();
  const usage = { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, total: 18 };
  target.usage('implementer', usage, 100);
  target.record('commit', {});
  const earlier = target.summary();
  target.usage('implementer', usage, 50);
  target.usage('reviewer', usage, 20);
  const summary = target.summary(earlier);
  expect(summary.roles.implementer!.calls).toBe(1);
  expect(summary.roles.implementer!.total).toBe(18);
  expect(summary.roles.implementer!.ms).toBe(50);
  expect(summary.roles.reviewer!.calls).toBe(1);
  expect(summary.total.total).toBe(36);
  expect(summary.counts).toStrictEqual({ usage: 2 });
  await target.close();
});

function failingLog(_t: TestContext): string[] {
  const written: string[] = [];
  vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
    written.push(String(chunk));
    return true;
  }) as never);
  return written;
}

test('a run whose log write fails keeps passing events to its listener and reports the error once', async (t) => {
  const written = failingLog(t);
  const seen: string[] = [];
  const target = await Recorder.create(
    await tempDir(),
    (record) => seen.push(String(record.kind)),
    fullDisk,
  );
  target.record('run.start', {});
  await new Promise((resolve) => setTimeout(resolve, 50));
  target.record('issue.start', {});
  target.record('issue.end', {});
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(seen).toStrictEqual(['run.start', 'issue.start', 'issue.end']);
  const reports = written.filter((line) => line.includes('ENOSPC'));
  expect(reports.length).toBe(1);
  expect(reports[0]!).toMatch(/^the run log /);
  await target.close();
});

test('a run whose log write fails closes its log without a throw or a hang', async (t) => {
  failingLog(t);
  const target = await Recorder.create(await tempDir(), undefined, fullDisk);
  target.record('run.start', {});
  await new Promise((resolve) => setTimeout(resolve, 50));
  await target.close();
});

test('a run whose log fails on its last write closes its log without a throw or a hang', async (t) => {
  failingLog(t);
  const target = await Recorder.create(await tempDir(), undefined, fullDisk);
  target.record('run.end', {});
  await target.close();
});

test('a run whose log file cannot be opened keeps running and closes its log', async (t) => {
  const written = failingLog(t);
  const root = await tempDir();
  const target = await Recorder.create(root, undefined, () =>
    createWriteStream(join(root, 'missing', 'run.jsonl'), { flags: 'a' }),
  );
  target.record('run.start', {});
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(written.filter((line) => line.includes('ENOENT')).length).toBe(1);
  await target.close();
});
