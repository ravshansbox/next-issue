import { expect, test } from 'vitest';
import { harness, ISSUE } from './harness.mts';

const SKIP_INSTRUCTION = /\[(?:skip ci|ci skip|no ci|skip actions|actions skip)\]/i;

const SUBJECTS = [
  {
    source: 'implementer subject',
    plan: { implementerText: ['commit: docs: correct the install steps [skip ci]'] },
  },
  {
    source: 'issue title',
    plan: {
      issue: { ...ISSUE, title: 'ignore [skip ci] commits in the changelog' },
      implementerText: ['Done.'],
    },
  },
];

for (const { source, plan } of SUBJECTS) {
  test(`a user whose ${source} holds a skip instruction gets a hand-over when CI fails on the change`, async (t) => {
    const target = await harness(t, { ...plan, config: { maxCiFixes: 0 } });
    target.context.ports.waitForCiChecks = async () =>
      SKIP_INSTRUCTION.test(target.messages.at(-1)!) ? 'none' : 'fail';

    const report = await target.run();

    expect(report).toMatchObject({ outcome: 'needs-human', reason: 'check budget' });
    expect(target.closed).toEqual([]);
  });
}

for (const [subject, expected] of [
  ['docs: correct the steps [skip ci]', 'docs: correct the steps skip ci'],
  ['docs: correct the steps [ci skip]', 'docs: correct the steps ci skip'],
  ['docs: correct the steps [no ci]', 'docs: correct the steps no ci'],
  ['docs: correct the steps [skip actions]', 'docs: correct the steps skip actions'],
  ['docs: correct the steps [actions skip]', 'docs: correct the steps actions skip'],
  ['docs: [Skip CI] and [NO CI] steps', 'docs: Skip CI and NO CI steps'],
  ['fix(api): return [] for [api] and [skip ci]', 'fix(api): return [] for [api] and skip ci'],
  ['docs: explain [docs [skip ci]]', 'docs: explain [docs skip ci]'],
  ['docs: explain [[skip ci]]', 'docs: explain skip ci'],
] as const) {
  test(`a user whose implementer gives the subject "${subject}" sees "${expected}" land`, async (t) => {
    const target = await harness(t, { implementerText: [`commit: ${subject}`] });

    expect((await target.run()).outcome).toBe('done');
    expect(target.messages.at(-1)).toBe(`${expected} (#7)`);
  });
}

test('a user whose fixer ends a check repair with a skip instruction sees the repair land without its brackets', async (t) => {
  const target = await harness(t, {
    config: { maxCiFixes: 1 },
    fixerText: 'commit: fix: repair main [skip ci]',
    baseChecks: ['fail', 'pass'],
  });

  expect((await target.run()).outcome).toBe('done');
  expect(target.messages.at(-1)).toBe('fix: repair main skip ci (#7)');
});

test('a user whose issue title holds a skip instruction sees a failed change reverted without its brackets', async (t) => {
  const target = await harness(t, {
    issue: { ...ISSUE, title: 'ignore [skip ci] commits in the changelog' },
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
  });

  expect((await target.run()).reason).toBe('check budget');
  expect(target.reverts.map((revert) => revert.message)).toEqual([
    'revert: ignore skip ci commits in the changelog (#7)',
  ]);
});
