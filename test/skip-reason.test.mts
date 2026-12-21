import { expect, test } from 'vitest';
import { parseConfig } from '../src/shared/config.mts';
import type { Issue } from '../src/shared/github.mts';
import { skipReason } from '../src/worker/skip.mts';
import { HARNESS_COMMANDS, ISSUE } from './harness.mts';

const config = parseConfig({ commands: HARNESS_COMMANDS });

function issue(labels: string[]): Issue {
  return { ...ISSUE, labels };
}

test('the worker claims a fresh issue only with the ready label', () => {
  expect(skipReason(issue(['status:todo']), config, false)).toBe(undefined);
  expect(skipReason(issue([]), config, false)).toBe('not-ready');
});

test('the worker skips an issue with the stop label whatever else it has', () => {
  for (const label of ['status:done', 'status:needs-human', 'status:blocked']) {
    expect(skipReason(issue(['status:todo', label]), config, false)).toBe('stop-label');
    expect(skipReason(issue([label]), config, true)).toBe('stop-label');
  }
});

test('the worker leaves alone an issue whose work is already in flight', () => {
  expect(skipReason(issue(['status:todo', 'status:in-progress']), config, false)).toBe('in-flight');
  expect(skipReason(issue(['status:todo', 'status:in-review']), config, false)).toBe('in-flight');
});

test('the worker resumes a saved issue whatever its ready and flight labels', () => {
  expect(skipReason(issue(['status:in-progress']), config, true)).toBe(undefined);
  expect(skipReason(issue(['status:in-review']), config, true)).toBe(undefined);
  expect(skipReason(issue([]), config, true)).toBe(undefined);
});

test('the worker claims an issue without the ready label when the ready label is empty', async () => {
  const open = { ...config, labels: { ...config.labels, ready: '' } };
  expect(skipReason(issue([]), open, false)).toBe(undefined);
  expect(skipReason(issue(['status:in-review']), open, false)).toBe('in-flight');
});
