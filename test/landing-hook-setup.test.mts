import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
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
    '#!/bin/sh\nif test -f required-version; then\n  printf "\\nInstalled-version: %s\\n" "$(cat installed-version)" >> "$1"\nfi\n',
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
  assert.equal(report.outcome, 'done', report.reason);
  assert.ok((await landedNames(other)).includes('implementer.txt'));
  assert.match(
    await git(other, 'log', '-1', '--format=%B', 'origin/main'),
    /^Installed-version: 2$/m,
  );
});
