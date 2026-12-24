import { chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type TestContext } from 'vitest';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { type Harness, harness, roles } from './harness.mts';
import { landedNames, useGit } from './real-git.mts';

const TESTS = 'test ! -e qa.txt || test -e implementer.txt';

async function hookedTarget(
  t: TestContext,
  script: string,
  format: string,
): Promise<{ target: Harness; root: string; other: string }> {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const hook = join(repo.root, '.git', 'hooks', 'pre-commit');
  await writeFile(hook, `#!/bin/sh\n${script}\n`);
  await chmod(hook, 0o755);
  const target = await harness(t, {
    root: repo.root,
    qaText: 'commit: test: cover the flag',
    config: {
      commands: {
        setup: 'true',
        format,
        typecheck: 'true',
        lint: 'true',
        test: TESTS,
        testChanged: TESTS,
      },
    },
  });
  useGit(target, (worktree) => writeFile(join(worktree, 'implementer.txt'), 'by the fixer\n'));
  target.context.ports.runCheck = PORTS.runCheck;
  return { target, root: repo.root, other };
}

test('a user whose pre-commit hook runs the tests gets the failing QA tests committed and the issue landed with no fixer call', async (t) => {
  const { target, other } = await hookedTarget(t, TESTS, 'true');

  const report = await target.run();

  expect({ outcome: report.outcome, reason: report.reason, roles: roles(target) }).toStrictEqual({
    outcome: 'done',
    reason: undefined,
    roles: ['qa', 'implementer', 'reviewer'],
  });
  expect(await landedNames(other)).toContain('implementer.txt');
});

test('a user with a pre-commit hook gets the QA tests formatted and committed without the hook, and the hook run on the implementer and landing commits', async (t) => {
  const { target, root, other } = await hookedTarget(
    t,
    `git diff --cached --name-only | tr '\\n' ' ' >> "$(git rev-parse --git-common-dir)/hooked"
echo >> "$(git rev-parse --git-common-dir)/hooked"`,
    'test -e implementer.txt || echo formatted > formatted.txt',
  );
  target.context.ports.runFormat = PORTS.runFormat;

  const report = await target.run();

  expect(report.outcome).toBe('done');
  const hooked = await readFile(join(root, '.git', 'hooked'), 'utf8');
  expect(
    hooked
      .trim()
      .split('\n')
      .map((line) => line.trim()),
  ).toStrictEqual(['implementer.txt', 'formatted.txt implementer.txt qa.txt']);
  expect(await landedNames(other)).toContain('formatted.txt');
});
