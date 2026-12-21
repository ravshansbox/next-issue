import { expect, test } from 'vitest';
import { AccountError } from '../src/worker/agents.mts';
import { watchIssues } from '../src/worker/watch.mts';

const ISSUE = {
  number: 7,
  title: 'Fix the thing',
  body: '',
  createdAt: '2026-01-01T00:00:00Z',
  labels: [],
};

test('a user whose watching run waits through empty passes and then hits a rate limit sees the first account wait of 1 minute', async () => {
  const waits: number[] = [];
  let pass = 0;
  await watchIssues({
    issues: async () => {
      pass += 1;
      return pass < 3 ? [] : [ISSUE];
    },
    process: async () => {
      throw new AccountError('implementer', 'rate_limit', 'You have hit your limit.');
    },
    stop: () => false,
    wait: async (minutes) => {
      waits.push(minutes);
      return waits.length < 3;
    },
    passEnd: async () => undefined,
    unreadable: () => undefined,
    unavailable: () => undefined,
    agentCalls: () => 0,
  });
  expect(waits).toStrictEqual([1, 2, 1]);
});
