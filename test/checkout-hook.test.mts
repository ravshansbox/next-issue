import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { huntWorktree } from '../src/worker/hunt.mts';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { harness } from './harness.mts';
import { landedNames, useGit } from './real-git.mts';

const HUSKY_SETUP = 'mkdir -p .husky/_ && touch .husky/_/husky.sh';

async function huskyRepository() {
  const { repo, other } = await clones();
  await mkdir(join(other, '.husky'));
  await writeFile(join(other, '.gitignore'), '.husky/_\n');
  await writeFile(
    join(other, '.husky', 'post-checkout'),
    '#!/bin/sh\n. "$(dirname "$0")/_/husky.sh"\n',
    { mode: 0o755 },
  );
  await git(other, 'add', '-A');
  await git(other, 'commit', '-q', '-m', 'Add a post-checkout hook');
  await git(other, 'push', '-q', 'origin', 'main');
  await git(repo.root, 'pull', '-q', 'origin', 'main');
  await git(repo.root, 'config', 'core.hooksPath', '.husky');
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  return { repo, other };
}

test('a user whose post-checkout hook needs the setup command gets the issue landed and done', async (t) => {
  const { repo, other } = await huskyRepository();
  const target = await harness(t, {
    root: repo.root,
    config: {
      commands: {
        setup: HUSKY_SETUP,
        format: 'true',
        typecheck: 'true',
        lint: 'true',
        testChanged: 'true',
      },
    },
  });
  useGit(target, async () => undefined);
  Object.assign(target.context.ports, { runSetup: PORTS.runSetup });

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(await landedNames(other)).toContain('implementer.txt');
});

test('a user whose post-checkout hook needs the setup command gets a worktree for each hunt', async () => {
  const { repo, other } = await huskyRepository();

  await huntWorktree(repo, 'main', 'origin');
  await git(other, 'commit', '-q', '--allow-empty', '-m', 'Move the base');
  await git(other, 'push', '-q', 'origin', 'main');
  const { commit } = await huntWorktree(repo, 'main', 'origin');

  expect(commit).toBe(await git(other, 'rev-parse', 'HEAD'));
});
