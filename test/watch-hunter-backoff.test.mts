import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccountError } from '../src/worker/agents.mts';
import { onOff } from '../src/worker/switch.mts';
import { watchIssues } from '../src/worker/watch.mts';

const ISSUE = {
  number: 7,
  title: 'Fix the thing',
  body: '',
  createdAt: '2026-01-01T00:00:00Z',
  labels: [],
};

test('a user of a watching run whose hunter succeeds during the wait after a rate_limit failure sees the next pass wait 1 minute', async () => {
  const waits: number[] = [];
  let calls = 0;
  let failed = false;
  await watchIssues({
    issues: async () => [ISSUE],
    process: async (issue) => {
      if (!failed) {
        failed = true;
        throw new AccountError('implementer', 'rate_limit', 'You have hit your limit.');
      }
      return { issue: issue.number, outcome: 'skipped', ciFixes: 0, reviewRounds: 0, ms: 0 };
    },
    stop: () => false,
    wait: async (minutes) => {
      waits.push(minutes);
      if (waits.length === 1) {
        calls += 1;
        return true;
      }
      return false;
    },
    passEnd: async () => undefined,
    unreadable: () => undefined,
    unavailable: () => undefined,
    agentCalls: () => calls,
    hunting: onOff(true),
    hunter: {
      cap: 1,
      ready: async () => [],
      hunt: async () => false,
      wait: async (_minutes, signal) =>
        new Promise((resolve) =>
          signal.addEventListener('abort', () => resolve(undefined), { once: true }),
        ),
    },
  });
  assert.deepEqual(waits, [1, 1]);
});
