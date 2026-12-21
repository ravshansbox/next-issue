import { expect, test } from 'vitest';
import {
  blockingFindings,
  formatVerdict,
  openFindings,
  parseVerdict,
  readVerdict,
  type Verdict,
} from '../src/worker/verdict.mts';

const BLOCKING: Verdict = {
  summary: 'One problem is left.',
  findings: [
    { severity: 'blocking', detail: 'The count is wrong.' },
    { severity: 'minor', detail: 'The name is long.' },
  ],
};

test('the worker reads the last json block of the reviewer text as the verdict', () => {
  const text = [
    'The rule says to end like this:',
    '```json\n{"summary": "example", "findings": []}\n```',
    'Here is my verdict.',
    '```json',
    JSON.stringify(BLOCKING, null, 2),
    '```',
  ].join('\n');
  expect(parseVerdict(text)).toStrictEqual(BLOCKING);
});

test('the worker reads a verdict whose strings hold three backticks', () => {
  const verdict: Verdict = {
    summary: 'Quote ```x``` here.',
    findings: [{ severity: 'blocking', detail: 'Add a test:\n```ts\nassert(x)\n```' }],
  };
  const text = [
    '```json\n{"summary": "example", "findings": []}\n```',
    '```json',
    JSON.stringify(verdict, null, 2),
    '```',
    'Done.',
  ].join('\n');
  expect(parseVerdict(text)).toStrictEqual(verdict);
  expect(parseVerdict(`\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\``)).toStrictEqual(verdict);
});

test('the worker reads a verdict whose strings quote a fenced json block', () => {
  const verdict: Verdict = {
    summary: 'Quote ```json\n{}\n``` here.',
    findings: [{ severity: 'blocking', detail: 'Add to config:\n```json\n{"a": 1}\n```' }],
  };
  const text = ['```json', JSON.stringify(verdict, null, 2), '```', 'Done.'].join('\n');
  expect(parseVerdict(text)).toStrictEqual(verdict);
  expect(parseVerdict(`\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\``)).toStrictEqual(verdict);
});

test('the worker finds no verdict when the last json block is invalid after a valid one', () => {
  const valid = JSON.stringify({ summary: 'ok', findings: [] });
  expect(parseVerdict(`\`\`\`json\n${valid}\n\`\`\`\n\`\`\`json\n{"summary": \n\`\`\``)).toBe(
    undefined,
  );
  expect(parseVerdict(`\`\`\`json\n${valid}\n\`\`\`\n\`\`\`json\n{"a": 1}\n\`\`\``)).toBe(
    undefined,
  );
});

test('the worker finds no verdict without a valid json block', () => {
  expect(parseVerdict('Looks good to me.')).toBe(undefined);
  expect(parseVerdict('```json\n{"summary": \n```')).toBe(undefined);
  expect(parseVerdict('```json\n{"summary": "x"}\n```')).toBe(undefined);
});

test('the worker reads a verdict in a json fence of any letter case', () => {
  const block = JSON.stringify(BLOCKING);
  expect(parseVerdict(`\`\`\`JSON\n${block}\n\`\`\``)).toStrictEqual(BLOCKING);
  expect(parseVerdict(`\`\`\`Json\n${block}\n\`\`\``)).toStrictEqual(BLOCKING);
});

test('the worker finds no verdict in a fence of another language that starts with json', () => {
  const block = JSON.stringify(BLOCKING);
  expect(parseVerdict(`\`\`\`jsonc\n${block}\n\`\`\``)).toBe(undefined);
  expect(parseVerdict(`\`\`\`json5\n${block}\n\`\`\``)).toBe(undefined);
});

test('the worker refuses a verdict value of the wrong shape', () => {
  expect(readVerdict(undefined)).toBe(undefined);
  expect(readVerdict('approve')).toBe(undefined);
  expect(readVerdict({ summary: 'x' })).toBe(undefined);
  expect(readVerdict({ findings: [] })).toBe(undefined);
  expect(readVerdict({ summary: 1, findings: [] })).toBe(undefined);
  expect(readVerdict(BLOCKING)).toStrictEqual(BLOCKING);
});

test('the worker refuses a verdict with a finding that is not complete', () => {
  const bad = (findings: unknown[]): unknown => ({ summary: 'x', findings });
  expect(readVerdict(bad([{ detail: 'no severity' }]))).toBe(undefined);
  expect(readVerdict(bad([{ severity: 'bad', detail: 'wrong severity' }]))).toBe(undefined);
  expect(readVerdict(bad([{ severity: 'blocking' }]))).toBe(undefined);
  expect(readVerdict(bad(['text']))).toBe(undefined);
  expect(readVerdict(bad([null]))).toBe(undefined);
});

test('the worker drops the verdict fields that it does not know', () => {
  expect(
    readVerdict({
      verdict: 'approve',
      summary: 'Good.',
      findings: [{ severity: 'minor', detail: 'long name', file: 'a.ts' }],
      score: 9,
    }),
  ).toStrictEqual({ summary: 'Good.', findings: [{ severity: 'minor', detail: 'long name' }] });
});

test('the worker keeps every finding open while a review round is left', () => {
  expect(blockingFindings(BLOCKING).length).toBe(1);
  expect(openFindings(BLOCKING, false)).toStrictEqual(BLOCKING.findings);
  const taste: Verdict = {
    summary: '',
    findings: [{ severity: 'minor', detail: 'taste' }],
  };
  expect(openFindings(taste, false).length).toBe(1);
});

test('the worker no longer keeps a minor finding open in the last round', () => {
  expect(openFindings(BLOCKING, true)).toStrictEqual([
    { severity: 'blocking', detail: 'The count is wrong.' },
  ]);
  const taste: Verdict = {
    summary: '',
    findings: [{ severity: 'minor', detail: 'taste' }],
  };
  expect(openFindings(taste, true)).toStrictEqual([]);
  expect(openFindings({ summary: '', findings: [] }, true)).toStrictEqual([]);
});

test('the worker ignores an approve or reject field that the reviewer adds', () => {
  expect(readVerdict({ verdict: 'approve', summary: 'Good enough.', findings: [] })).toStrictEqual({
    summary: 'Good enough.',
    findings: [],
  });
  const contradictory = readVerdict({
    verdict: 'approve',
    summary: 'Good enough.',
    findings: [{ severity: 'blocking', detail: 'The migration drops the table.' }],
  })!;
  const open = openFindings(contradictory, true);
  expect(open.length).toBe(1);
  expect(formatVerdict(contradictory, open)).toMatch(/### next-issue · Review: changes requested/);
});

test('the worker shows the head, the summary and every finding of a verdict', () => {
  const text = formatVerdict(BLOCKING, BLOCKING.findings);
  expect(text).toMatch(/### next-issue · Review: changes requested/);
  expect(text).toMatch(/One problem is left\./);
  expect(text).toMatch(/- \*\*blocking\*\* The count is wrong\./);
  expect(text).toMatch(/- \*\*minor\*\* The name is long\./);
  expect(formatVerdict({ summary: 'Good.', findings: [] }, [])).toMatch(/Review: approved/);
});

test('the worker says why an approval leaves a finding', () => {
  const taste: Verdict = {
    summary: 'Taste only.',
    findings: [{ severity: 'minor', detail: 'The name is long.' }],
  };
  const text = formatVerdict(taste, []);
  expect(text).toMatch(/### next-issue · Review: approved/);
  expect(text).toMatch(/- \*\*minor\*\* The name is long\./);
  expect(text).toMatch(/the review budget is spent/);
  expect(formatVerdict(taste, taste.findings)).not.toMatch(/the review budget is spent/);
});
