import { setTimeout as delay } from 'node:timers/promises';
import { expect, test } from 'vitest';
import type { Issue } from '../src/shared/github.mts';
import { APPROVE, harness, ISSUE, runLoop } from './harness.mts';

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
