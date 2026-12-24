import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { clones, git } from './clones.mts';
import { APPROVE, changes, harness, ISSUE, result } from './harness.mts';
import { landedNames, useGit, writeFiles } from './real-git.mts';

const TEST_FILE = 'flag.test.mjs';

test('a user with no commands.testChanged whose issue asks for a regression test of working behaviour gets the test of the QA agent landed when the issue is closed as done', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const target = await harness(t, {
    root: repo.root,
    issue: { ...ISSUE, body: `The flag must work. Cover it with a test in ${TEST_FILE}.` },
  });
  useGit(target, async () => undefined);
  const reviews: string[] = [];
  target.context.ports.runAgent = async (_recorder, request) => {
    if (request.name === 'qa') {
      await writeFiles(request.cwd, { [TEST_FILE]: 'export {};\n' });
      return result('commit: test: cover the flag');
    }
    const covered = existsSync(join(request.cwd, TEST_FILE));
    if (request.name === 'implementer') {
      return result(covered ? `done: a.txt holds the flag and ${TEST_FILE} covers it.` : '');
    }
    reviews.push(request.prompt);
    const verdict = covered ? APPROVE : changes(`${TEST_FILE} is missing.`);
    return result(`\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\``);
  };
  const landedAtClose: string[] = [];
  const closeIssue = target.context.ports.closeIssue;
  target.context.ports.closeIssue = async (...args) => {
    landedAtClose.push(...(await landedNames(other)));
    return closeIssue(...args);
  };

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(target.closed).toStrictEqual([7]);
  expect(reviews).toHaveLength(1);
  expect(reviews[0]).toContain('+export {};');
  expect(await landedNames(other)).toContain(TEST_FILE);
  expect(landedAtClose).toContain(TEST_FILE);
});
