import { expect, type TestContext, test } from 'vitest';
import { PORTS } from '../src/worker/ports.mts';
import type { Repo } from '../src/shared/git.mts';
import { clones, git } from './clones.mts';
import { type Harness, HARNESS_COMMANDS, harness, ISSUE, type Plan, roles } from './harness.mts';
import { landedNames, useGit } from './real-git.mts';

const RUNS_THE_NEW_TEST = 'test ! -f qa.txt || test -f implementer.txt';

async function run(t: TestContext, repo: Repo, testCommand: string, plan: Plan = {}) {
  const target: Harness = await harness(t, {
    ...plan,
    root: repo.root,
    qaText: 'The new test is in qa.txt.\ncommit: test: cover the flag',
    config: {
      commands: {
        ...HARNESS_COMMANDS,
        setup: 'true',
        format: 'true',
        typecheck: 'true',
        lint: 'true',
        testChanged: testCommand,
      },
    },
  });
  useGit(target, async () => {});
  target.context.ports.runCheck = PORTS.runCheck;
  const report = await target.run();
  return { target, report };
}

test('a user who corrects the test command and answers a QA tests pass hand-over with a comment sees the saved QA tests run again and the change land when the QA agent has nothing to change', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const first = await run(t, repo, 'true');
  expect(first.report.reason).toBe('QA tests pass');

  const retried = await run(t, repo, RUNS_THE_NEW_TEST, {
    issue: { ...ISSUE, labels: ['status:todo', 'status:needs-human'] },
    thread: [
      { author: 'maintainer', body: first.target.comments.at(-1)! },
      {
        author: 'maintainer',
        body: 'The test command skipped the new test. I corrected commands.testChanged, try again.',
      },
    ],
  });

  expect(retried.report.outcome, retried.target.comments.at(-1)).toBe('done');
  expect(roles(retried.target)).toStrictEqual(['qa', 'implementer', 'reviewer']);
  expect(await landedNames(other)).toEqual(expect.arrayContaining(['implementer.txt', 'qa.txt']));
});
