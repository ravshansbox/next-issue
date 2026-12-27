import { expect, test } from 'vitest';
import { harness, ISSUE } from './harness.mts';

test('a user whose revert lands on main while the local base fetch fails gets the halt saved and the next issue blocked', async (t) => {
  const first = await harness(t, {
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
    landedFetchFails: true,
  });
  const report = await first.run();
  expect(report.halt).toBe(undefined);
  const state = await first.state();
  expect(state?.halted).toBe(true);
  expect(first.comments.at(-1) ?? '').toMatch(
    /revert may be on `main`, and its checks were not awaited/,
  );
  const other = await harness(t, { root: first.context.repo.root, issue: { ...ISSUE, number: 8 } });
  const blocked = await other.run();
  expect(blocked.outcome).toBe('stopped');
  expect(blocked.reason).toBe('base unchecked');
  expect(other.landed).toStrictEqual([]);
});

test('a user whose revert lands on main while the local base cannot fast-forward gets the revert confirmed and the answered hand-over resumes review with no second revert', async (t) => {
  const first = await harness(t, {
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
    landedBaseUpdated: false,
  });
  const report = await first.run();
  expect(report.outcome).toBe('needs-human');
  const state = await first.state();
  expect(state?.halted).toBe(undefined);
  expect(state?.reverting).toBe(undefined);
  expect(state?.landed).toBe(undefined);
  expect(state?.phase).toBe('review');
  const comment = first.comments.at(-1) ?? '';
  expect(comment).toMatch(/The harness reverted the change on main\.$/);
  expect(comment).not.toMatch(/revert may be on/);
  expect(first.localBase).toBe(undefined);
  expect(first.context.recorder.summary().counts['base.behind']).toBe(2);
  const resumed = await harness(t, {
    root: first.context.repo.root,
    issue: { ...ISSUE, labels: ['status:needs-human'] },
    config: { maxCiFixes: 0 },
    thread: [
      { author: 'maintainer', body: comment, createdAt: '2026-01-01T00:00:01Z' },
      { author: 'owner', body: 'Keep it.', createdAt: '2026-01-01T00:00:02Z' },
    ],
    writers: ['owner'],
  });
  const resume = await resumed.run();
  expect(resume.outcome).toBe('done');
  expect(resume.reason).toBe(undefined);
  expect(resumed.reverts).toStrictEqual([]);
  expect(resumed.prompts.some((entry) => entry.role === 'reviewer')).toBe(true);
  expect(resumed.comments.some((body) => body.includes('needs help'))).toBe(false);
});
