import { expect, test } from 'vitest';
import {
  parseCommitSubject,
  parseDone,
  parseQuestions,
  parseSummary,
  parseResolved,
  parseUnrelated,
} from '../src/worker/agent-reply.mts';
import { withoutClosingReferences } from '../src/shared/text.mts';

const FALLBACK = 'fix: fallback';

test('the worker reads the commit subject from the last line of the agent text', () => {
  expect(parseCommitSubject('Done.\ncommit: feat: add a flag', FALLBACK)).toBe('feat: add a flag');
});

test('the worker reads the last commit line as the subject when the agent quoted the rule earlier', () => {
  expect(
    parseCommitSubject(
      'I will end with commit: <subject>\ncommit: docs: wrong\nDone.\ncommit: fix: right',
      FALLBACK,
    ),
  ).toBe('fix: right');
});

test('the worker reads a commit line in other letter cases and with extra spaces', () => {
  expect(parseCommitSubject('Commit:   fix: trim', FALLBACK)).toBe('fix: trim');
});

test('the worker falls back to the default subject when the agent gives no commit line', () => {
  expect(parseCommitSubject('No subject here', FALLBACK)).toBe(FALLBACK);
  expect(parseCommitSubject('commit:   ', FALLBACK)).toBe(FALLBACK);
  expect(parseCommitSubject('', FALLBACK)).toBe(FALLBACK);
});

test('the worker falls back to the default subject when the agent writes a bare commit line followed by prose', () => {
  expect(parseCommitSubject('Done.\ncommit:\n\nThe tests pass now.', FALLBACK)).toBe(FALLBACK);
  expect(
    parseCommitSubject('commit: docs: earlier\nDone.\ncommit:   \r\nThe tests pass now.', FALLBACK),
  ).toBe(FALLBACK);
});

test('the worker drops the backticks an agent wrapped the commit subject in', () => {
  expect(parseCommitSubject('commit: `fix(ucps): re-probe a batch`', FALLBACK)).toBe(
    'fix(ucps): re-probe a batch',
  );
  expect(parseCommitSubject('commit: ``build: lint``', FALLBACK)).toBe('build: lint');
  expect(parseCommitSubject('commit: ` ci: deploy `', FALLBACK)).toBe('ci: deploy');
});

test('the worker keeps a backtick inside the commit subject', () => {
  expect(parseCommitSubject('commit: fix(api): reject a `null` body', FALLBACK)).toBe(
    'fix(api): reject a `null` body',
  );
});

test('the worker falls back to the default subject when the commit subject is only backticks', () => {
  expect(parseCommitSubject('commit: `', FALLBACK)).toBe(FALLBACK);
  expect(parseCommitSubject('commit: ``', FALLBACK)).toBe(FALLBACK);
  expect(parseCommitSubject('commit: ```', FALLBACK)).toBe(FALLBACK);
});

test('the worker reads the unrelated failure from the marker line of the fixer', () => {
  expect(parseUnrelated('looked at it\nunrelated: the spec fails on main too')).toBe(
    'the spec fails on main too',
  );
  expect(parseUnrelated('UNRELATED:   spaced  ')).toBe('spaced');
});

test('the worker reads the last unrelated marker line when the fixer quoted the rule earlier', () => {
  expect(parseUnrelated('unrelated: <one sentence>\nchecked\nunrelated: main fails too')).toBe(
    'main fails too',
  );
});

test('the worker finds no unrelated failure in a reply without the marker', () => {
  expect(parseUnrelated('commit: fix: the thing')).toBe(undefined);
  expect(parseUnrelated('unrelated:   ')).toBe(undefined);
  expect(parseUnrelated('')).toBe(undefined);
});

test('the worker finds no unrelated failure in a bare marker line followed by a commit line', () => {
  expect(parseUnrelated('Fixed the test.\nunrelated:\ncommit: fix: guard the null body')).toBe(
    undefined,
  );
  expect(parseUnrelated('unrelated:   \n\ncommit: fix: guard')).toBe(undefined);
});

test('the worker treats a placeholder unrelated value as no dispute', () => {
  for (const value of ['none', 'None', 'NONE', 'n/a', 'N/A', '-', ' none ']) {
    expect(parseUnrelated(`fixed it\nunrelated: ${value}`), value).toBe(undefined);
  }
});

test('the worker reads the settled note from the last resolved marker line', () => {
  expect(parseResolved('resolved: <how>\nran it\nresolved: the test failed before the fix')).toBe(
    'the test failed before the fix',
  );
  expect(parseResolved('resolved:   ')).toBe(undefined);
  expect(parseResolved('unrelated: wrong')).toBe(undefined);
});

test('the worker treats a placeholder resolved value as no settlement', () => {
  for (const value of ['none', 'None', 'NONE', 'n/a', 'N/A', '-', ' none ']) {
    expect(parseResolved(`fixed it\nresolved: ${value}`), value).toBe(undefined);
  }
});

test('the worker finds no settled note in a bare resolved line followed by a commit line', () => {
  expect(parseResolved('resolved:\ncommit: fix: guard the null body')).toBe(undefined);
  expect(parseResolved('resolved:\n\nAdded the test.')).toBe(undefined);
});

test('the worker drops each closing keyword with its issue reference from a commit subject', () => {
  expect(withoutClosingReferences('fix: x (closes #7)', FALLBACK)).toBe('fix: x');
  expect(withoutClosingReferences('fix: x, fixes #7 and resolves #8', FALLBACK)).toBe('fix: x');
  expect(withoutClosingReferences('feat: y Closed: owner/repo#3', FALLBACK)).toBe('feat: y');
  expect(
    withoutClosingReferences('fix: z [resolve https://github.com/o/r/issues/4]', FALLBACK),
  ).toBe('fix: z');
  expect(withoutClosingReferences('fix: #7 count the issues', FALLBACK)).toBe(
    'fix: count the issues',
  );
  expect(withoutClosingReferences('closes #7', FALLBACK)).toBe(FALLBACK);
});

test('the worker drops a closing keyword with a GH-number reference in any case from a commit subject', () => {
  expect(withoutClosingReferences('fix: handle empty input, closes GH-42', FALLBACK)).toBe(
    'fix: handle empty input',
  );
  expect(withoutClosingReferences('fix: x (Fixes gh-7)', FALLBACK)).toBe('fix: x');
  expect(withoutClosingReferences('fix: resolves GH-12', FALLBACK)).toBe(FALLBACK);
});

test('the worker leaves no leading punctuation when a commit subject starts with a closing reference', () => {
  expect(withoutClosingReferences('Fix #12: handle crash', FALLBACK)).toBe('handle crash');
  expect(withoutClosingReferences('Closes #5 - add retry', FALLBACK)).toBe('add retry');
  expect(withoutClosingReferences('Fix #4 — add retry', FALLBACK)).toBe('add retry');
  expect(withoutClosingReferences('Fix #4: -1 off by one', FALLBACK)).toBe('-1 off by one');
  expect(withoutClosingReferences('Fix #3 (api): x', FALLBACK)).toBe(FALLBACK);
});

test('the worker gives the fallback subject when only the commit type is left after it drops closing references', () => {
  expect(withoutClosingReferences('fix: resolve #12', FALLBACK)).toBe(FALLBACK);
  expect(withoutClosingReferences('feat(api): closes #7', FALLBACK)).toBe(FALLBACK);
  expect(withoutClosingReferences('fix: fix #7', FALLBACK)).toBe(FALLBACK);
  expect(withoutClosingReferences('fix: #7', FALLBACK)).toBe(FALLBACK);
  expect(withoutClosingReferences('fix!: closes #7', FALLBACK)).toBe(FALLBACK);
});

test('the worker keeps a commit subject with no closing reference', () => {
  expect(withoutClosingReferences('fix: resolve issue #7', FALLBACK)).toBe('fix: resolve issue #7');
  expect(withoutClosingReferences('fix: close the socket (refs #7)', FALLBACK)).toBe(
    'fix: close the socket (refs #7)',
  );
});

test('the worker keeps a commit subject whose number is followed by word characters', () => {
  for (const subject of [
    'fix: resolve #1password sync',
    'feat: close #12th item',
    'fix: fixes #12345abc',
    'fix: closes GH-12x thing',
    'fix: closes o/r#3b thing',
    'fix: closes https://github.com/o/r/issues/4a thing',
  ]) {
    expect(withoutClosingReferences(subject, FALLBACK)).toBe(subject);
  }
});

test('the worker finds no dispute when a fixer that fixed the cause wrote a prose unrelated line before its closing lines', () => {
  const reply =
    'Unrelated: I also saw a flaky test in foo.\nThe fix guards the null body.\n\ncommit: fix: guard the null body';
  expect(parseUnrelated(reply)).toBe(undefined);
  expect(parseResolved(reply.replace('Unrelated', 'Resolved'))).toBe(undefined);
  expect(parseCommitSubject(reply, FALLBACK)).toBe('fix: guard the null body');
});

test('the worker reads an unrelated marker in the closing lines next to the commit line', () => {
  expect(parseUnrelated('Checked main.\n\nunrelated: main fails too\n\ncommit: fix: none')).toBe(
    'main fails too',
  );
  expect(parseResolved('Ran it.\nresolved: the test fails before the fix\n')).toBe(
    'the test fails before the fix',
  );
});

test('the worker treats a placeholder with a trailing full stop or exclamation mark as no dispute', () => {
  for (const value of ['none.', 'None!', 'N/A.', '-.', 'none. ']) {
    expect(parseUnrelated(`fixed it\nunrelated: ${value}`), value).toBe(undefined);
    expect(parseResolved(`fixed it\nresolved: ${value}`), value).toBe(undefined);
  }
});

test('the worker reads a marker line that the agent wrapped in backticks', () => {
  expect(parseCommitSubject('Done.\n`commit: feat: x`', FALLBACK)).toBe('feat: x');
  expect(parseUnrelated('Checked.\n``unrelated: main fails too``')).toBe('main fails too');
  expect(parseResolved('Ran it.\n`resolved: the test fails before`')).toBe('the test fails before');
  expect(parseDone('Already there.\n`done: src/a.mts:3 does it`')).toBe('src/a.mts:3 does it');
  expect(parseQuestions('`question: 1. Which one?`')).toStrictEqual(['Which one?']);
});

test('the worker reads an unrelated or resolved marker that the fixer put inside a code fence at the end of its reply', () => {
  expect(parseUnrelated('Checked main.\n```\nunrelated: main fails\n```')).toBe('main fails');
  expect(parseResolved('Ran it.\n```text\nresolved: the test fails before\n```\n')).toBe(
    'the test fails before',
  );
  expect(
    parseUnrelated(
      '```\nUnrelated: a flaky test in foo.\n```\nThe fix guards it.\ncommit: fix: guard',
    ),
  ).toBe(undefined);
});

test('the worker ignores a question line that the implementer quoted inside a code fence', () => {
  const reply = 'The test fails:\n```\nquestion: 1. Is this a marker?\n```\ncommit: fix: x';
  expect(parseQuestions(reply)).toStrictEqual([]);
});

test('the worker ignores a question line inside a tilde fence', () => {
  expect(parseQuestions('~~~text\nquestion: 1. Quoted?\n~~~')).toStrictEqual([]);
});

test('the worker reads a question line outside a code fence even when a fence comes before it', () => {
  const reply = '```\nquestion: 1. Quoted?\n```\nquestion: 1. Real?';
  expect(parseQuestions(reply)).toStrictEqual(['Real?']);
});

test('the worker ignores a question line after a tilde line inside a backtick fence', () => {
  expect(parseQuestions('```\n~~~\nquestion: 1. Quoted?\n```')).toStrictEqual([]);
});

test('the worker reads a question line after a tilde fence that quoted a backtick line', () => {
  expect(parseQuestions('~~~\n```\n~~~\nquestion: 1. Real?')).toStrictEqual(['Real?']);
});

test('the worker ignores a question line after a shorter backtick line inside a longer backtick fence', () => {
  expect(parseQuestions('````\n```\nquestion: 1. Quoted?\n````')).toStrictEqual([]);
});

test('the worker ignores a done line after a shorter tilde line inside a longer tilde fence', () => {
  expect(parseDone('~~~~\n~~~\ndone: quoted\n~~~~')).toBe(undefined);
});

test('the worker reads a done line after a longer closing fence', () => {
  expect(parseDone('```\ndone: quoted\n````\ndone: real')).toBe('real');
});

test('the worker ignores a done line inside a code fence', () => {
  expect(parseDone('```\ndone: quoted\n```')).toBe(undefined);
});

test('the worker reads a done line outside a code fence', () => {
  expect(parseDone('```\ndone: quoted\n```\ndone: real')).toBe('real');
});

test('the worker keeps the real commit subject and summary when a later code fence holds example markers', () => {
  const reply =
    'summary: real\ncommit: fix: real\n```\nsummary: example\ncommit: docs: example\n```';
  expect(parseCommitSubject(reply, FALLBACK)).toBe('fix: real');
  expect(parseSummary(reply)).toBe('real');
});

test('the worker ends a question of the implementer at the next marker line', () => {
  const reply = [
    'question: 1. Which scope?',
    'a) all',
    'summary: asked',
    'Closing text.',
    'question: 2. Which name?',
    'a) fast',
    '`commit: feat: x`',
  ].join('\n');
  expect(parseQuestions(reply)).toStrictEqual(['Which scope?\na) all', 'Which name?\na) fast']);
});

test('the worker reads no question when the implementer writes prose after a placeholder question line', () => {
  expect(parseQuestions('question: none\n\nThe change is complete.')).toStrictEqual([]);
});
