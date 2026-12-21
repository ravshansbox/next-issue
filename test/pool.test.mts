import { expect, test } from 'vitest';
import { type Loop, runIssues } from '../src/worker/loop.mts';
import { issue, report } from './loop-harness.mts';
import type { IssueReport, Outcome } from '../src/shared/summary.mts';

type Pool = Loop & {
  started: number[];
  finish: (number: number, outcome: Outcome, halt?: boolean) => Promise<void>;
};

function pool(numbers: number[], concurrency: number, stops: boolean[] = []): Pool {
  const pending = new Map<number, (value: IssueReport) => void>();
  const fake: Pool = {
    started: [],
    concurrency,
    issues: async () => numbers.map(issue),
    process: (target) =>
      new Promise((resolve) => {
        fake.started.push(target.number);
        pending.set(target.number, resolve);
      }),
    stop: () => stops.shift() ?? false,
    finish: async (number, outcome, halt) => {
      pending.get(number)!({ ...report(number, outcome), ...(halt ? { halt } : {}) });
      await new Promise((resolve) => setImmediate(resolve));
    },
  };
  return fake;
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

test('a user with concurrency 2 gets two issues handled at once and the next one claimed as soon as a slot frees up', async () => {
  const fake = pool([1, 2, 3, 4], 2);
  const result = runIssues(fake);
  await settle();
  expect(fake.started).toStrictEqual([1, 2]);
  await fake.finish(2, 'done');
  expect(fake.started).toStrictEqual([1, 2, 3]);
  await fake.finish(1, 'done');
  await fake.finish(3, 'done');
  await fake.finish(4, 'done');
  expect((await result).reports.map((entry) => entry.issue)).toStrictEqual([2, 1, 3, 4]);
});

test('a user with concurrency 2 who asks to stop gets no new claim and every running issue finished', async () => {
  const fake = pool([1, 2, 3], 2);
  let stopped = false;
  fake.stop = () => stopped;
  const result = runIssues(fake);
  await settle();
  stopped = true;
  await fake.finish(1, 'done');
  expect(fake.started).toStrictEqual([1, 2]);
  await fake.finish(2, 'done');
  const end = await result;
  expect(end.reports.map((entry) => entry.issue)).toStrictEqual([1, 2]);
  expect(end.stoppedAt).toBe(1);
});

test('a user with concurrency 2 whose issue leaves main broken gets no new claim and the run ended once the running issue ends', async () => {
  const fake = pool([1, 2, 3], 2);
  const result = runIssues(fake);
  await settle();
  await fake.finish(1, 'needs-human', true);
  expect(fake.started).toStrictEqual([1, 2]);
  await fake.finish(2, 'done');
  const end = await result;
  expect(end.reports.length).toBe(2);
  expect(end.stoppedAt).toBe(1);
});

test('a user with concurrency 2 whose fetch fails gets no new claim and the running issue finished', async () => {
  const fake = pool([1, 2, 3], 2);
  const failure = new Error('gh failed');
  const lists = [[issue(1), issue(2), issue(3)]];
  fake.issues = async () => {
    const next = lists.shift();
    if (next === undefined) {
      throw failure;
    }
    return next;
  };
  const result = runIssues(fake);
  await settle();
  await fake.finish(1, 'done');
  expect(fake.started).toStrictEqual([1, 2]);
  await fake.finish(2, 'done');
  const end = await result;
  expect(end.reports.map((entry) => entry.issue)).toStrictEqual([1, 2]);
  expect(end.error).toBe(failure);
});

test('a user with concurrency 2 whose issue is skipped while another runs does not get it tried again in that run', async () => {
  const fake = pool([1, 2], 2);
  const result = runIssues(fake);
  await settle();
  await fake.finish(2, 'skipped');
  await fake.finish(1, 'done');
  expect(fake.started).toStrictEqual([1, 2]);
  expect((await result).reports.length).toBe(2);
});

test('a user with concurrency 2 whose issue throws gets the error and the other report once the other running issue ends', async () => {
  const fake = pool([1, 2, 3], 2);
  const failure = new Error('boom');
  const process = fake.process;
  fake.process = (target) => (target.number === 1 ? Promise.reject(failure) : process(target));
  let ended = false;
  const result = runIssues(fake).finally(() => {
    ended = true;
  });
  await settle();
  expect(ended).toBe(false);
  expect(fake.started).toStrictEqual([2]);
  await fake.finish(2, 'done');
  const end = await result;
  expect(end.crash?.failure).toBe(failure);
  expect(end.reports.map((entry) => entry.issue)).toStrictEqual([2]);
  expect(fake.started).toStrictEqual([2]);
});
