import assert from 'node:assert/strict';
import { test } from 'node:test';
import { harness, ISSUE } from './harness.mts';

test('a user whose revert lands on main while the local base fetch fails gets the halt saved and the next issue blocked', async (t) => {
  const first = await harness(t, {
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
    landedFetchFails: true,
  });
  const report = await first.run();
  assert.equal(report.halt, true);
  const state = await first.state();
  assert.equal(state?.halted, true);
  assert.match(
    first.comments.at(-1) ?? '',
    /revert may be on `main`, and its checks were not awaited/,
  );
  const other = await harness(t, { root: first.context.repo.root, issue: { ...ISSUE, number: 8 } });
  const blocked = await other.run();
  assert.equal(blocked.outcome, 'stopped');
  assert.equal(blocked.reason, 'base unchecked');
  assert.deepEqual(other.landed, []);
});

test('a user whose revert lands on main while the local base cannot fast-forward gets the revert confirmed and the answered hand-over resumes review with no second revert', async (t) => {
  const first = await harness(t, {
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
    landedBaseUpdated: false,
  });
  const report = await first.run();
  assert.equal(report.outcome, 'needs-human');
  const state = await first.state();
  assert.equal(state?.halted, undefined);
  assert.equal(state?.reverting, undefined);
  assert.equal(state?.landed, undefined);
  assert.equal(state?.phase, 'review');
  const comment = first.comments.at(-1) ?? '';
  assert.match(comment, /The harness reverted the change on main\.$/);
  assert.doesNotMatch(comment, /revert may be on/);
  assert.equal(first.localBase, undefined);
  assert.equal(first.context.recorder.summary().counts['base.behind'], 2);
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
  assert.equal(resume.outcome, 'done');
  assert.equal(resume.reason, undefined);
  assert.deepEqual(resumed.reverts, []);
  assert.equal(
    resumed.prompts.some((entry) => entry.role === 'reviewer'),
    true,
  );
  assert.equal(
    resumed.comments.some((body) => body.includes('needs help')),
    false,
  );
});
