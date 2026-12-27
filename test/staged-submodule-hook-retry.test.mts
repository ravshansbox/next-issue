import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { PORTS } from '../src/worker/ports.mts';
import { clones, commit, git } from './clones.mts';
import { harness, roles } from './harness.mts';
import { remoteMain, useGit } from './real-git.mts';
import { tempDir } from './temp-dir.mts';

test('a user whose fixer only corrects a rejected commit subject gets the staged submodule pin and changelog landed', async (t) => {
  const dependency = await tempDir();
  await git(dependency, 'init', '-q', '-b', 'main');
  const previous = await commit(dependency, 'old.txt');
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  await git(
    repo.root,
    '-c',
    'protocol.file.allow=always',
    'submodule',
    'add',
    dependency,
    'vendor',
  );
  await git(repo.root, 'commit', '-qm', 'Add dependency');
  await git(repo.root, 'push', '-q', 'origin', 'main');
  const updated = await commit(dependency, 'new.txt');
  await writeFile(
    join(repo.root, '.git', 'hooks', 'commit-msg'),
    [
      '#!/bin/sh',
      'if ! git diff --cached --quiet -- vendor; then',
      '  grep -q "^fix(deps): " "$1" || { echo "Use fix(deps) for this commit" >&2; exit 1; }',
      'fi',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const target = await harness(t, {
    root: repo.root,
    qaText: 'no-tests: This only updates a dependency pin and its changelog.',
    implementerText: ['commit: fix: bump vendor'],
    fixerText: 'commit: fix(deps): bump vendor',
    config: {
      commands: {
        setup: 'git -c protocol.file.allow=always submodule update --init',
        format: 'true',
        typecheck: 'true',
        lint: 'true',
        testChanged: 'true',
      },
    },
  });
  const { ports } = target.context;
  const runAgent = ports.runAgent;
  let stagedPinAtFixerStart: string | undefined;
  let checkoutAtFixerStart: string | undefined;
  useGit(target, async () => undefined);
  Object.assign(ports, {
    runSetup: PORTS.runSetup,
    runCheck: PORTS.runCheck,
    runAgent: async (...args: Parameters<typeof runAgent>) => {
      const [, { cwd, name }] = args;
      if (name === 'implementer') {
        expect(await git(join(cwd, 'vendor'), 'rev-parse', 'HEAD')).toBe(previous);
        await git(cwd, 'update-index', '--cacheinfo', `160000,${updated},vendor`);
        await writeFile(join(cwd, 'CHANGELOG.md'), 'Updated vendor.\n');
      } else if (name === 'fixer') {
        stagedPinAtFixerStart = (await git(cwd, 'ls-files', '--stage', '--', 'vendor')).split(
          ' ',
        )[1];
        checkoutAtFixerStart = await git(join(cwd, 'vendor'), 'rev-parse', 'HEAD');
      }
      return runAgent(...args);
    },
  });

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'fixer', 'reviewer']);
  const landed = await remoteMain(other);
  expect(await git(other, 'log', '-1', '--format=%s', landed)).toBe('fix(deps): bump vendor (#7)');
  expect(await git(other, 'show', `${landed}:CHANGELOG.md`)).toBe('Updated vendor.');
  expect({
    checkoutAtFixerStart,
    stagedPinAtFixerStart,
    landedPin: await git(other, 'rev-parse', `${landed}:vendor`),
  }).toStrictEqual({
    checkoutAtFixerStart: previous,
    stagedPinAtFixerStart: updated,
    landedPin: updated,
  });
});
