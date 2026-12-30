import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { harness } from './harness.mts';
import { remoteMain, useGit } from './real-git.mts';

test('a user whose testChanged command selects tests from uncommitted changes gets the changed file checked and the issue handed over when it fails', async (t) => {
  const { repo } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const testChanged = [
    'if git status --porcelain --untracked-files=all | grep -q implementer.txt; then exit 1; fi;',
    'if git diff --name-only HEAD | grep -q implementer.txt; then exit 1; fi',
  ].join(' ');
  const target = await harness(t, {
    root: repo.root,
    config: {
      maxCiFixes: 0,
      commands: {
        setup: 'true',
        format: 'true',
        typecheck: 'true',
        lint: 'true',
        testChanged,
      },
    },
  });
  useGit(target, async () => undefined);
  Object.assign(target.context.ports, {
    runSetup: PORTS.runSetup,
    runCheck: PORTS.runCheck,
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(target.landed).toStrictEqual([]);
});

test('a user with a force-added shell regression test sees it fail in QA and land after the fix', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const regression = '.github/scripts/flag.test.sh';
  await mkdir(join(repo.root, '.github', 'scripts'), { recursive: true });
  await mkdir(join(repo.root, 'scripts'));
  await writeFile(join(repo.root, '.gitignore'), '.*\n');
  await writeFile(join(repo.root, 'flag.txt'), 'off\n');
  await writeFile(
    join(repo.root, 'scripts', 'test-changed.mjs'),
    await readFile(new URL('../scripts/test-changed.mjs', import.meta.url)),
  );
  await git(repo.root, 'add', '--force', '.gitignore', 'flag.txt', 'scripts/test-changed.mjs');
  await git(repo.root, 'commit', '-qm', 'chore: set up changed tests');
  await git(repo.root, 'push', '-q', 'origin', 'main');
  const target = await harness(t, {
    root: repo.root,
    config: {
      commands: {
        setup: 'true',
        format: 'true',
        typecheck: 'true',
        lint: 'true',
        testChanged: 'node scripts/test-changed.mjs',
      },
    },
    qaText: 'commit: test: check that the flag is on',
    implementerText: ['commit: fix: turn the flag on'],
  });
  const agent = target.context.ports.runAgent;
  useGit(target, async () => undefined);
  Object.assign(target.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  target.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'qa') {
      await mkdir(join(request.cwd, '.github', 'scripts'), { recursive: true });
      await writeFile(join(request.cwd, regression), 'grep -qx on flag.txt\n');
      await git(request.cwd, 'add', '--force', regression);
      await writeFile(join(request.cwd, '.github', 'scripts', 'scratch.test.sh'), 'exit 1\n');
    }
    if (request.name === 'implementer') {
      await writeFile(join(request.cwd, 'flag.txt'), 'on\n');
    }
    return agent(recorder, request);
  };

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(await git(other, 'show', `${await remoteMain(other)}:${regression}`)).toBe(
    'grep -qx on flag.txt',
  );
});
