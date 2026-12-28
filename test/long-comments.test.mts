import { expect, test } from 'vitest';
import type { Verdict } from '../src/worker/verdict.mts';
import { APPROVE, changes, harness, roles } from './harness.mts';

const CUT = /\n\nThis comment was too long for GitHub and was cut\.$/;

test('a user whose reviewer approves with a summary longer than a GitHub comment sees the verdict cut to fit and the change lands', async (t) => {
  const long: Verdict = { summary: `Good. ${'x'.repeat(70000)}`, findings: [] };
  const target = await harness(t, { verdicts: [long] });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  const body = target.comments[1]!;
  expect(body.length <= 65536).toBeTruthy();
  expect(body).toMatch(
    /^### next-issue · Review: approved\n\n### Reviewer · `default` · `default`\n\nGood\./,
  );
  expect(body).toMatch(CUT);
});

test('a user whose reviewer gives long findings of emoji sees the verdict cut between whole characters', async (t) => {
  const target = await harness(t, { verdicts: [changes(`x${'😀'.repeat(40000)}`), APPROVE] });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  const body = target.comments[1]!;
  expect(body.length <= 65536).toBeTruthy();
  expect(body).not.toMatch(/\p{Cs}/u);
  expect(body).toMatch(CUT);
});

test('a user whose fixer disputes with a note longer than a GitHub comment sees the fixer comment cut to fit and the next review runs', async (t) => {
  const target = await harness(t, {
    verdicts: [changes('The count is wrong.'), APPROVE],
    fixerText: [`unrelated: ${'y'.repeat(70000)}`],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer', 'fixer', 'reviewer']);
  const body = target.comments[2]!;
  expect(body.length <= 65536).toBeTruthy();
  expect(body).toMatch(/^### next-issue · Fixer: no change · `default` · `default`\n\nyyy/);
  expect(body).toMatch(CUT);
});

test('a user whose fixer settles with a note longer than a GitHub comment sees the fixer comment cut to fit and the next review runs', async (t) => {
  const target = await harness(t, {
    verdicts: [changes('Show the test fail.'), APPROVE],
    fixerText: [`resolved: ${'z'.repeat(70000)}`],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  const body = target.comments[2]!;
  expect(body.length <= 65536).toBeTruthy();
  expect(body).toMatch(
    /^### next-issue · Fixer: settled with no change · `default` · `default`\n\nzzz/,
  );
  expect(body).toMatch(CUT);
});
