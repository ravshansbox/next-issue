import { setTimeout as delay } from 'node:timers/promises';
import { expect, test, type TestContext } from 'vitest';
import { parseArgs } from '../src/shared/args.mts';
import type { Issue } from '../src/shared/github.mts';
import { pendingIssueBatch } from '../src/worker/pending.mts';
import { processIssue } from '../src/worker/pipeline.mts';
import { watchRun } from '../src/worker/run.mts';
import { onOff } from '../src/worker/switch.mts';
import { APPROVE, type Harness, harness, ISSUE, result, runLoop } from './harness.mts';
import { until } from './helpers.mts';
import { queueLines } from './queue.mts';

const WAIT_MS = 1000;

const LATER: Issue = { ...ISSUE, number: 8, createdAt: '2026-01-02T00:00:00Z' };

test('a user with concurrency 1 who files an issue while the only other issue is reviewed sees it worked on while that issue waits for its checks', async (t) => {
  const open = [ISSUE];
  const target = await harness(t, { open, verdicts: [APPROVE, APPROVE] });
  const { ports } = target.context;
  const order: string[] = [];
  let working = 0;
  let most = 0;
  let laterStarted = (): void => undefined;
  const later = new Promise<void>((resolve) => {
    laterStarted = resolve;
  });
  const runAgent = ports.runAgent;
  ports.runAgent = async (recorder, request) => {
    const issue = /# Issue #(\d+)/.exec(request.prompt)?.[1];
    order.push(`${request.name} #${issue}`);
    if (request.name === 'reviewer' && issue === '7') {
      open.push(LATER);
    }
    if (issue === '8') {
      laterStarted();
    }
    working += 1;
    most = Math.max(most, working);
    try {
      return await runAgent(recorder, request);
    } finally {
      working -= 1;
    }
  };
  const waitForCiChecks = ports.waitForCiChecks;
  let waits = 0;
  ports.waitForCiChecks = async (...args) => {
    waits += 1;
    if (waits > 1) {
      return waitForCiChecks(...args);
    }
    await Promise.race([later, delay(WAIT_MS)]);
    order.push('checks of #7 end');
    return waitForCiChecks(...args);
  };

  const reports = await runLoop(target);

  expect(reports.map((report) => [report.issue, report.outcome])).toStrictEqual([
    [7, 'done'],
    [8, 'done'],
  ]);
  expect(order.slice(0, 4)).toStrictEqual(['qa #7', 'implementer #7', 'reviewer #7', 'qa #8']);
  expect(order).toContain('checks of #7 end');
  expect(most).toBe(1);
});

async function huntingRun(t: TestContext, filedWhen: (order: string[]) => boolean) {
  const open = [ISSUE];
  const target: Harness = await harness(t, {
    open,
    verdicts: [APPROVE, APPROVE],
    config: { huntCap: 5 },
  });
  const { context } = target;
  const order: string[] = [];
  let working = 0;
  let most = 0;
  let filed = false;
  const runAgent = context.ports.runAgent;
  context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'hunter') {
      if (filed) {
        return runAgent(recorder, request);
      }
      await until(() => filedWhen(order), 'the moment to file #8');
      filed = true;
      open.push(LATER);
      return result('Filed.\nissue: https://github.com/acme/tool/issues/8');
    }
    const issue = /# Issue #(\d+)/.exec(request.prompt)?.[1];
    order.push(`${request.name} #${issue}`);
    working += 1;
    most = Math.max(most, working);
    try {
      return await runAgent(recorder, request);
    } finally {
      working -= 1;
    }
  };

  const start = async () => {
    let stopped = false;
    const { reports } = await watchRun(
      parseArgs(['start', '--watch', 'on', '--hunt', 'on']),
      {
        issues: (running) => pendingIssueBatch(context, running),
        process: (issue, slot) => processIssue(context, issue, slot),
        stop: () => stopped,
        concurrency: 1,
      },
      context,
      {
        interrupts: {
          afterIssue: () => false,
          afterRound: () => false,
          sleep: async () => {
            stopped = true;
            return false;
          },
        },
        watching: onOff(true),
      },
      async () => undefined,
    );
    return reports.map((report) => [report.issue, report.outcome]);
  };

  return { target, order, start, most: () => most };
}

test('a user with concurrency 1 whose hunter files an issue while the only running issue waits for its checks sees it worked on before those checks end', async (t) => {
  let checking = false;
  const run = await huntingRun(t, () => checking);
  const { ports } = run.target.context;
  const waitForCiChecks = ports.waitForCiChecks;
  let waits = 0;
  ports.waitForCiChecks = async (...args) => {
    waits += 1;
    if (waits > 1) {
      return waitForCiChecks(...args);
    }
    checking = true;
    await Promise.race([
      until(() => run.order.includes('qa #8'), 'the QA of #8').catch(() => undefined),
      delay(WAIT_MS),
    ]);
    run.order.push('checks of #7 end');
    return waitForCiChecks(...args);
  };

  const reports = await run.start();

  expect(reports).toStrictEqual([
    [7, 'done'],
    [8, 'done'],
  ]);
  expect(run.order).toContain('qa #8');
  expect(run.order.indexOf('qa #8')).toBeLessThan(run.order.indexOf('checks of #7 end'));
  expect(run.most()).toBe(1);
});

test('a user with concurrency 1 whose hunter files an issue while the only slot is busy sees it pending in status and worked on only once the slot frees', async (t) => {
  const run = await huntingRun(t, (order) => order.includes('implementer #7'));
  const runAgent = run.target.context.ports.runAgent;
  let startedWhileBusy: string[] = [];
  run.target.context.ports.runAgent = async (recorder, request) => {
    const reply = await runAgent(recorder, request);
    if (request.name === 'implementer' && startedWhileBusy.length === 0) {
      await expect.poll(() => queueLines(run.target)).toContain('pending: #8');
      startedWhileBusy = [...run.order];
    }
    return reply;
  };

  const reports = await run.start();

  expect(reports).toStrictEqual([
    [7, 'done'],
    [8, 'done'],
  ]);
  expect(startedWhileBusy).toStrictEqual(['qa #7', 'implementer #7']);
  expect(run.most()).toBe(1);
});
