import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { clones, git } from './clones.mts';
import { harness } from './harness.mts';
import { useGit } from './real-git.mts';
import { tempDir } from './temp-dir.mts';

test('a user whose git config sets diff.external gets the patch of the change sent to the reviewer', async (t) => {
  const { repo } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const tool = join(await tempDir(), 'diff-tool');
  await writeFile(tool, '#!/bin/sh\necho "$1 --- Text"\necho "No syntactic changes."\n');
  await chmod(tool, 0o755);
  await git(repo.root, 'config', 'diff.external', tool);
  const target = await harness(t, { root: repo.root });
  useGit(target, async () => undefined);
  const report = await target.run();
  expect(report.outcome, report.reason).toBe('done');
  const review = target.prompts.find((entry) => entry.role === 'reviewer')!.prompt;
  expect(review).toContain('+implementer');
});
