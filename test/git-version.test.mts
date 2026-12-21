import { expect, test } from 'vitest';
import { gitVersionError } from '../src/worker/git-version.mts';

test('the worker accepts git 2.40 and later, including vendor suffixes', () => {
  for (const output of [
    'git version 2.40.0',
    'git version 2.53.0',
    'git version 2.45.0.windows.1',
    'git version 2.41.0 (Apple Git-154)',
    'git version 3.0.0',
  ]) {
    expect(gitVersionError(output), output).toBe(undefined);
  }
});

test('the worker refuses git older than 2.40 with an error that names both versions', () => {
  expect(gitVersionError('git version 2.34.1')).toBe(
    'git 2.34.1 is too old: next-issue needs git 2.40 or later',
  );
  expect(gitVersionError('git version 2.39.3 (Apple Git-146)')).toBe(
    'git 2.39.3 is too old: next-issue needs git 2.40 or later',
  );
});

test('the worker refuses a git --version output it cannot read', () => {
  expect(gitVersionError('hello') ?? '').toMatch(/cannot read the git version from "hello"/);
});
