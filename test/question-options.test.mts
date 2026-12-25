import { expect, test } from 'vitest';
import { harness, ISSUE } from './harness.mts';

const REPLY = [
  'I made no change, because the issue leaves two points open.',
  '',
  'question: 1. Should the flag apply to every command?',
  'a) (recommended) Yes. Trade-off: one place to set it, but it changes `status` too.',
  'b) Only to `start`. Trade-off: a smaller change, but the commands differ.',
  '',
  'question: 2. Which name should the flag have?',
  'a) `--fast`. Trade-off: short, but vague.',
  'b) (recommended) `--skip-checks`. Trade-off: longer, but clear.',
].join('\n');

const OPTIONS = REPLY.split('\n').filter((line) => /^[ab]\)/.test(line));

test('a person who gets implementer questions with the options on their own lines sees every option in the hand-over comment and the issue body', async (t) => {
  const target = await harness(t, {
    implementerText: [REPLY],
    fresh: ISSUE,
  });

  const report = await target.run();

  expect(report.reason).toBe('questions');
  for (const option of OPTIONS) {
    expect.soft(target.issueNotes.at(-1)!.body).toContain(option);
    expect.soft(target.bodies.at(-1)!.body).toContain(option);
  }
});

test('a person whose implementer put a blank line between a question and its options sees the options in the hand-over comment and the issue body without the commit and summary lines', async (t) => {
  const reply = [
    'question: 1. Which name should the flag have?',
    '',
    'a) `--fast`. Trade-off: short, but vague.',
    '',
    'b) (recommended) `--skip-checks`. Trade-off: longer, but clear.',
    'summary: I asked about the name.',
    'commit: feat: add a flag',
  ].join('\n');
  const target = await harness(t, { implementerText: [reply], fresh: ISSUE });

  await target.run();

  for (const body of [target.issueNotes.at(-1)!.body, target.bodies.at(-1)!.body]) {
    expect.soft(body).toContain('a) `--fast`. Trade-off: short, but vague.');
    expect.soft(body).toContain('b) (recommended) `--skip-checks`. Trade-off: longer, but clear.');
    expect.soft(body).not.toContain('I asked about the name.');
    expect.soft(body).not.toContain('feat: add a flag');
  }
});
