import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { clones, git } from './clones.mts';
import { harness } from './harness.mts';
import { remoteMain, useGit } from './real-git.mts';

for (const [subject, expected] of [
  ['fix(api): return [] when no user matches', 'fix(api): return [] when no user matches'],
  ['fix: call close() once', 'fix: call close() once'],
  ['docs: explain the [ ] checkbox', 'docs: explain the [ ] checkbox'],
  ['fix: return [] (closes #7)', 'fix: return []'],
  ['fix: call close() once (closes #7, fixes #8)', 'fix: call close() once'],
] as const) {
  test(`a user whose implementer gives the subject "${subject}" finds "${expected}" on the base branch`, async (t) => {
    const { repo, other } = await clones();
    await git(repo.root, 'config', 'user.name', 't');
    await git(repo.root, 'config', 'user.email', 't@t');
    const target = await harness(t, {
      root: repo.root,
      implementerText: [`summary: Done.\ncommit: ${subject}`],
    });
    useGit(target, (worktree) => writeFile(join(worktree, 'fixer.txt'), 'fixer\n'));

    const report = await target.run();

    expect(report.outcome, report.reason).toBe('done');
    const landed = await git(other, 'log', '-1', '--format=%s', await remoteMain(other));
    expect(landed).toBe(`${expected} (#7)`);
  });
}
