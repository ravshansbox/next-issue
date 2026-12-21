import { expect, test } from 'vitest';
import { APPROVE, changes, harness, ISSUE } from './harness.mts';

const IMPLEMENTED = 'Done.\ncommit: feat: add the flag (closes #7)';

test('a user whose change gets a review fix sees it land under the subject of the implementer', async (t) => {
  const target = await harness(t, {
    implementerText: [IMPLEMENTED],
    verdicts: [changes('The count is wrong.'), APPROVE],
    fixerText: 'Done.\ncommit: test: cover the empty input',
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.messages.at(-2)!).toMatch(/^test: cover the empty input \(#7\)$/);
  expect(target.messages.at(-1)!).toBe('feat: add the flag (#7)');
});

test('a user whose review fixer gives no subject sees the change land under the subject of the implementer', async (t) => {
  const target = await harness(t, {
    implementerText: [IMPLEMENTED],
    verdicts: [changes('The count is wrong.'), APPROVE],
    fixerText: 'Done.',
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.messages.at(-1)!).toBe('feat: add the flag (#7)');
});

test('a user whose reviewed change is reverted on the base branch gets it reapplied under the subject of the implementer', async (t) => {
  const target = await harness(t, {
    implementerText: [IMPLEMENTED],
    verdicts: [changes('The count is wrong.'), APPROVE],
    fixerText: ['Done.\ncommit: test: cover the empty input', 'unrelated: the server is down'],
    baseChecks: ['fail'],
  });
  const report = await target.run();
  expect(report.reason).toBe('unrelated failure');
  expect(target.reapplies).toStrictEqual(['feat: add the flag (#7)']);
});

test('a user whose landed check fix is reverted on the base branch gets the change reapplied under the subject of the implementer', async (t) => {
  const target = await harness(t, {
    config: { maxCiFixes: 1 },
    implementerText: [IMPLEMENTED],
    fixerText: 'Done.\ncommit: fix: repair main',
    baseChecks: ['fail', 'fail'],
  });
  const report = await target.run();
  expect(report.reason).toBe('check budget');
  expect(target.messages.at(-1)!).toBe('fix: repair main (#7)');
  expect(target.reapplies).toStrictEqual(['feat: add the flag (#7)']);
});

async function retry(t: Parameters<typeof harness>[0], first: Awaited<ReturnType<typeof harness>>) {
  const saved = await first.state();
  const target = await harness(t, { saved, issue: { ...ISSUE, labels: [] }, baseMoved: true });
  target.context.ports.isOnBase = async () => false;
  expect((await target.run()).outcome).toBe('done');
  return target;
}

test('a user who retries an issue whose landed check fix was reverted sees the change land under the subject of the implementer', async (t) => {
  const first = await harness(t, {
    config: { maxCiFixes: 1 },
    implementerText: [IMPLEMENTED],
    fixerText: 'Done.\ncommit: fix: repair main',
    baseChecks: ['fail', 'fail'],
  });
  expect((await first.run()).reason).toBe('check budget');
  const target = await retry(t, first);
  expect(target.messages.at(-1)!).toBe('feat: add the flag (#7)');
});

test('a user who retries an issue whose check fix failed to land and was reverted sees the change land under the subject of the implementer', async (t) => {
  const first = await harness(t, {
    implementerText: [IMPLEMENTED],
    fixerText: 'Done.\ncommit: fix: repair main',
    baseChecks: ['fail'],
  });
  const startMerge = first.context.ports.startMerge;
  first.context.ports.startMerge = async (...args) => {
    if (first.landed.length > 0) {
      throw new Error('git: merge failed');
    }
    return startMerge(...args);
  };
  expect((await first.run()).reason).toBe('fix landing error');
  const target = await retry(t, first);
  expect(target.messages.at(-1)!).toBe('feat: add the flag (#7)');
});

test('a user who retries an issue whose run stopped during the revert of a landed check fix sees the change land under the subject of the implementer', async (t) => {
  const first = await harness(t, {
    config: { maxCiFixes: 1 },
    implementerText: [IMPLEMENTED],
    fixerText: 'Done.\ncommit: fix: repair main',
    baseChecks: ['fail', 'fail'],
    revertLandsAndStops: true,
  });
  expect((await first.run()).outcome).toBe('stopped');
  const saved = await first.state();
  const resumed = await harness(t, { saved, issue: { ...ISSUE, labels: [] } });
  resumed.context.ports.isOnBase = async (_worktree, _base, _remote, sha) =>
    sha === saved?.reverting;
  expect((await resumed.run()).reason).toBe('revert stopped');
  const target = await retry(t, resumed);
  expect(target.messages.at(-1)!).toBe('feat: add the flag (#7)');
});

test('a user whose implementer ends the subject with an issue suffix sees the change land with only the suffix of its own issue', async (t) => {
  const target = await harness(t, {
    implementerText: ['Done.\ncommit: feat: add the flag (#12) (#7)'],
  });
  expect((await target.run()).outcome).toBe('done');
  expect(target.messages.at(-1)!).toBe('feat: add the flag (#7)');
});

test('a user whose implementer gives no subject sees the change land under the issue title', async (t) => {
  const target = await harness(t, { implementerText: ['Done.'] });
  expect((await target.run()).outcome).toBe('done');
  expect(target.messages.at(-1)!).toBe('fix: Add a flag (#7)');
});
