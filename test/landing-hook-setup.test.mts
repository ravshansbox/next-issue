import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { HARNESS_COMMANDS, harness } from './harness.mts';
import { landedNames, pushBase, useGit } from './real-git.mts';

test('the worker lands an approved change with commit hooks using the merged base dependencies', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const hooks = join(repo.root, '.git', 'hooks');
  await writeFile(
    join(hooks, 'pre-commit'),
    '#!/bin/sh\nif test -f required-version && ! cmp -s required-version installed-version; then\n  echo "run setup to install the required version" >&2\n  exit 1\nfi\n',
    { mode: 0o755 },
  );
  await writeFile(
    join(hooks, 'commit-msg'),
    '#!/bin/sh\nif test -f required-version; then\n  cat installed-version > "$(dirname "$0")/version-seen"\nfi\n',
    { mode: 0o755 },
  );
  const target = await harness(t, {
    root: repo.root,
    config: {
      commands: {
        ...HARNESS_COMMANDS,
        setup: 'if test -f required-version; then cp required-version installed-version; fi',
      },
    },
  });
  useGit(target, async () => {});
  const { ports } = target.context;
  ports.runSetup = PORTS.runSetup;
  const runAgent = ports.runAgent;
  ports.runAgent = async (recorder, request) => {
    if (request.name === 'reviewer') {
      await pushBase(other, { '.gitignore': 'installed-version\n', 'required-version': '2\n' });
    }
    return runAgent(recorder, request);
  };
  const report = await target.run();
  expect(report.outcome, report.reason).toBe('done');
  expect((await landedNames(other)).includes('implementer.txt')).toBeTruthy();
  expect(await readFile(join(hooks, 'version-seen'), 'utf8')).toBe('2\n');
});

test('the worker lands a resolved conflict when the base upgrades a dependency used by its commit hook', async (t) => {
  const { repo, other } = await clones();
  await pushBase(other, { '.gitignore': 'installed-version\n', 'required-version': '1\n' });
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  await writeFile(
    join(repo.root, '.git', 'hooks', 'pre-commit'),
    '#!/bin/sh\ncmp -s required-version installed-version || { echo "run setup to install the required version" >&2; exit 1; }\n',
    { mode: 0o755 },
  );
  const target = await harness(t, {
    root: repo.root,
    config: {
      commands: { ...HARNESS_COMMANDS, setup: 'cp required-version installed-version' },
    },
  });
  useGit(target, (worktree) => writeFile(join(worktree, 'a.txt'), 'base and issue\n'));
  const { ports } = target.context;
  ports.runSetup = PORTS.runSetup;
  const runAgent = ports.runAgent;
  let reviews = 0;
  ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      await writeFile(join(request.cwd, 'a.txt'), 'issue\n');
    } else if (request.name === 'reviewer' && ++reviews === 1) {
      await pushBase(other, { 'a.txt': 'base\n', 'required-version': '2\n' });
    }
    return runAgent(recorder, request);
  };

  const report = await target.run();
  expect(report.outcome, report.reason).toBe('done');
  await landedNames(other);
  expect(await git(other, 'show', 'origin/main:a.txt')).toBe('base and issue');
});
