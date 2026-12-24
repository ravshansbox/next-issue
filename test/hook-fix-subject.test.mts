import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type TestContext } from 'vitest';
import { HookError } from '../src/shared/git-commit.mts';
import { clones, git } from './clones.mts';
import { harness, type Plan, roles } from './harness.mts';
import { remoteMain, useGit } from './real-git.mts';

async function hookedRepository(t: TestContext, name: string, script: string, plan: Plan) {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const hook = join(repo.root, '.git', 'hooks', name);
  await writeFile(hook, `#!/bin/sh\n${script}\n`);
  await chmod(hook, 0o755);
  const target = await harness(t, { ...plan, root: repo.root });
  useGit(target, (worktree) => writeFile(join(worktree, 'implementer.txt'), 'by the fixer\n'));
  const landedSubject = async () => git(other, 'log', '-1', '--format=%s', await remoteMain(other));
  return { target, landedSubject };
}

test('a user whose pre-commit hook rejects the implementer’s code sees the change land under the subject of the implementer', async (t) => {
  const { target, landedSubject } = await hookedRepository(
    t,
    'pre-commit',
    'if grep -q "^implementer$" implementer.txt; then\n  echo "implementer.txt: x is never used" >&2\n  exit 1\nfi',
    {
      implementerText: ['summary: Added the flag.\ncommit: feat: add the flag'],
      fixerText: 'summary: Removed an unused variable.\ncommit: style: remove an unused variable',
    },
  );

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'fixer', 'reviewer']);
  expect(await landedSubject()).toBe('feat: add the flag (#7)');
});

for (const name of ['prepare-commit-msg', 'commit-msg']) {
  test(`a user whose ${name} hook rejects the subject of the implementer sees the change land under the subject of the fixer`, async (t) => {
    const { target, landedSubject } = await hookedRepository(
      t,
      name,
      'grep -q "^feat" "$1" || { echo "the subject must start with feat" >&2; exit 1; }',
      {
        implementerText: ['commit: chore: add the flag'],
        fixerText: 'commit: feat: add the flag',
      },
    );

    const report = await target.run();

    expect(report.outcome, report.reason).toBe('done');
    expect(roles(target)).toStrictEqual(['qa', 'implementer', 'fixer', 'reviewer']);
    expect(await landedSubject()).toBe('feat: add the flag (#7)');
  });
}

test('a user whose format command fails on the implementer’s code sees the change land under the subject of the implementer', async (t) => {
  const target = await harness(t, {
    formatCodes: [1],
    implementerText: ['commit: feat: add the flag'],
    fixerText: 'commit: style: close a bracket',
  });

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(target.messages.at(-1)).toBe('feat: add the flag (#7)');
});

test('a user whose format command fails during landing sees the change land under the subject it had before', async (t) => {
  const target = await harness(t, {
    formatCodes: [0, 1],
    implementerText: ['commit: feat: add the flag'],
    fixerText: 'commit: style: close a bracket',
  });

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(roles(target)).toContain('fixer');
  expect(target.messages.at(-1)).toBe('feat: add the flag (#7)');
});

test('a user whose pre-commit hook fails during landing sees the change land under the subject it had before', async (t) => {
  const target = await harness(t, {
    implementerText: ['commit: feat: add the flag'],
    fixerText: 'commit: style: remove an unused variable',
  });
  const squashOnto = target.context.ports.squashOnto;
  let failed = false;
  target.context.ports.squashOnto = async (...args) => {
    if (!failed) {
      failed = true;
      throw new HookError('x is never used', 'pre-commit');
    }
    return squashOnto(...args);
  };

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(roles(target)).toContain('fixer');
  expect(target.messages.at(-1)).toBe('feat: add the flag (#7)');
});
