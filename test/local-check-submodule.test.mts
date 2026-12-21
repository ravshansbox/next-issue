import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { PORTS } from '../src/worker/ports.mts';
import { clones, commit, git } from './clones.mts';
import { harness } from './harness.mts';
import { landedNames, useGit } from './real-git.mts';
import { tempDir } from './temp-dir.mts';

async function repositoryWithSubmodule() {
  const dependency = await tempDir();
  await git(dependency, 'init', '-q', '-b', 'main');
  await commit(dependency, 'source.txt');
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
  return { repo, other };
}

test('a user whose setup generates a file inside a submodule gets the local checks and an unrelated change lands', async (t) => {
  const { repo, other } = await repositoryWithSubmodule();
  const target = await harness(t, {
    root: repo.root,
    config: {
      commands: {
        setup:
          'git -c protocol.file.allow=always submodule update --init && touch vendor/generated.conf',
        format: 'true',
        typecheck: 'true',
        lint: 'true',
        test: 'test -f vendor/generated.conf',
      },
    },
  });
  useGit(target, async () => undefined);
  Object.assign(target.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });

  const report = await target.run();
  assert.equal(report.outcome, 'done', report.reason);
  assert.ok((await landedNames(other)).includes('implementer.txt'));
});

test('a worker whose setup refreshes a submodule rejects a change that fails against the pinned dependency', async (t) => {
  const dependency = await tempDir();
  await git(dependency, 'init', '-q', '-b', 'main');
  const pinned = await commit(dependency, 'source.txt');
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
  await git(repo.root, 'commit', '-qm', 'Pin dependency');
  await git(repo.root, 'push', '-q', 'origin', 'main');
  await commit(dependency, 'new-api.txt');

  const target = await harness(t, {
    root: repo.root,
    config: {
      maxCiFixes: 0,
      commands: {
        setup: [
          'git -c protocol.file.allow=always submodule update --init',
          'if test -f implementer.txt; then git -c protocol.file.allow=always submodule update --remote; fi',
          'touch vendor/generated.conf',
        ].join(' && '),
        format: 'true',
        typecheck: 'test -f vendor/generated.conf',
        lint: 'true',
        test: 'test ! -f implementer.txt || test -f vendor/new-api.txt',
      },
    },
  });
  useGit(target, async () => undefined);
  Object.assign(target.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });

  const report = await target.run();
  const names = await landedNames(other);
  assert.equal(await git(other, 'rev-parse', 'origin/main:vendor'), pinned);
  assert.equal(report.outcome, 'needs-human');
  assert.equal(
    report.reason,
    'local checks failed: test ! -f implementer.txt || test -f vendor/new-api.txt',
  );
  assert.ok(!names.includes('implementer.txt'));
});

test('a worker discards tracked submodule edits between local checks and hands over when the next check fails', async (t) => {
  const { repo, other } = await repositoryWithSubmodule();
  const target = await harness(t, {
    root: repo.root,
    config: {
      maxCiFixes: 0,
      commands: {
        setup: 'git -c protocol.file.allow=always submodule update --init',
        format: 'true',
        typecheck: 'true',
        lint: 'echo updated > vendor/source.txt',
        test: 'grep -qx updated vendor/source.txt',
      },
    },
  });
  useGit(target, async () => undefined);
  Object.assign(target.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });

  const report = await target.run();
  assert.ok(
    !(await landedNames(other)).includes('implementer.txt'),
    `Worker incorrectly pushed the change and reported ${report.outcome}`,
  );
  assert.equal(report.outcome, 'needs-human');
  assert.match(report.reason ?? '', /^local checks failed: grep/);
});

test('a worker discards the reviewer’s tracked submodule edits and hands over when the local check fails', async (t) => {
  const { repo, other } = await repositoryWithSubmodule();
  const target = await harness(t, {
    root: repo.root,
    config: {
      maxCiFixes: 0,
      commands: {
        setup: 'git -c protocol.file.allow=always submodule update --init',
        format: 'true',
        typecheck: 'true',
        lint: 'true',
        test: 'grep -qx updated vendor/source.txt',
      },
    },
  });
  useGit(target, async () => undefined);
  const { ports } = target.context;
  const runAgent = ports.runAgent;
  Object.assign(ports, {
    runSetup: PORTS.runSetup,
    runCheck: PORTS.runCheck,
    runAgent: async (...args: Parameters<typeof runAgent>) => {
      const [, request] = args;
      if (request.name === 'reviewer') {
        await writeFile(join(request.cwd, 'vendor', 'source.txt'), 'updated\n');
      }
      return runAgent(...args);
    },
  });

  const report = await target.run();
  assert.ok(
    !(await landedNames(other)).includes('implementer.txt'),
    `Worker incorrectly pushed the change and reported ${report.outcome}`,
  );
  assert.equal(report.outcome, 'needs-human');
  assert.match(report.reason ?? '', /^local checks failed:/);
});
