import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { PORTS } from '../src/worker/ports.mts';
import { clones, commit, commitNestedRepository, git } from './clones.mts';
import { harness } from './harness.mts';
import { landedNames, useGit } from './real-git.mts';
import { tempDir } from './temp-dir.mts';
import { writeFile as writeText } from 'node:fs/promises';

const BASES = [
  { base: 'a submodule', strayGitlink: false },
  { base: 'a submodule and a nested repository without a .gitmodules entry', strayGitlink: true },
];

async function repositoryWithSubmodule({ strayGitlink = false } = {}) {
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
  if (strayGitlink) {
    await commitNestedRepository(repo.root);
  }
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
        lint: 'test -f vendor/generated.conf',
        testChanged: 'true',
      },
    },
  });
  useGit(target, async () => undefined);
  Object.assign(target.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });

  const report = await target.run();
  expect(report.outcome, report.reason).toBe('done');
  expect((await landedNames(other)).includes('implementer.txt')).toBeTruthy();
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

  const marker = join(await tempDir(), 'after-merge');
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
        lint: `test ! -f ${marker} || test ! -f implementer.txt || test -f vendor/new-api.txt`,
        testChanged: 'true',
      },
    },
  });
  useGit(target, async () => undefined);
  let setups = 0;
  Object.assign(target.context.ports, {
    runSetup: async (command: string, cwd: string, timeoutMs: number) => {
      const result = await PORTS.runSetup(command, cwd, timeoutMs);
      setups += 1;
      if (setups > 1) {
        await writeText(marker, '');
      }
      return result;
    },
    runCheck: PORTS.runCheck,
  });

  const report = await target.run();
  const names = await landedNames(other);
  expect(await git(other, 'rev-parse', 'origin/main:vendor')).toBe(pinned);
  expect(report.outcome).toBe('needs-human');
  expect(report.reason ?? '').toMatch(
    /^local checks failed: test ! -f .*after-merge.*test ! -f implementer\.txt || test -f vendor\/new-api\.txt$/,
  );
  expect(!names.includes('implementer.txt')).toBeTruthy();
});

test.for(BASES)(
  'a worker whose base holds $base discards tracked submodule edits between local checks and hands over when the next check fails',
  async ({ strayGitlink }, t) => {
    const { repo, other } = await repositoryWithSubmodule({ strayGitlink });
    const marker = join(await tempDir(), 'after-merge');
    const target = await harness(t, {
      root: repo.root,
      config: {
        maxCiFixes: 0,
        commands: {
          setup: 'git -c protocol.file.allow=always submodule update --init vendor',
          format: 'true',
          typecheck: 'echo updated > vendor/source.txt',
          lint: `test ! -f ${marker} || grep -qx updated vendor/source.txt`,
          testChanged: 'true',
        },
      },
    });
    useGit(target, async () => undefined);
    let setups = 0;
    Object.assign(target.context.ports, {
      runSetup: async (command: string, cwd: string, timeoutMs: number) => {
        const result = await PORTS.runSetup(command, cwd, timeoutMs);
        setups += 1;
        if (setups > 1) {
          await writeText(marker, '');
        }
        return result;
      },
      runCheck: PORTS.runCheck,
    });

    const report = await target.run();
    expect(
      !(await landedNames(other)).includes('implementer.txt'),
      `Worker incorrectly pushed the change and reported ${report.outcome}`,
    ).toBeTruthy();
    expect(report.outcome).toBe('needs-human');
    expect(report.reason ?? '').toMatch(
      /^local checks failed: .*grep -qx updated vendor\/source\.txt$/,
    );
  },
);

test.for(BASES)(
  'a worker whose base holds $base discards the reviewer’s tracked submodule edits and hands over when the local check fails',
  async ({ strayGitlink }, t) => {
    const { repo, other } = await repositoryWithSubmodule({ strayGitlink });
    const marker = join(await tempDir(), 'after-merge');
    const target = await harness(t, {
      root: repo.root,
      config: {
        maxCiFixes: 0,
        commands: {
          setup: 'git -c protocol.file.allow=always submodule update --init vendor',
          format: 'true',
          typecheck: 'true',
          lint: `test ! -f ${marker} || grep -qx updated vendor/source.txt`,
          testChanged: 'true',
        },
      },
    });
    useGit(target, async () => undefined);
    const { ports } = target.context;
    const runAgent = ports.runAgent;
    let setups = 0;
    Object.assign(ports, {
      runSetup: async (command: string, cwd: string, timeoutMs: number) => {
        const result = await PORTS.runSetup(command, cwd, timeoutMs);
        setups += 1;
        if (setups > 1) {
          await writeText(marker, '');
        }
        return result;
      },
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
    expect(
      !(await landedNames(other)).includes('implementer.txt'),
      `Worker incorrectly pushed the change and reported ${report.outcome}`,
    ).toBeTruthy();
    expect(report.outcome).toBe('needs-human');
    expect(report.reason ?? '').toMatch(/^local checks failed:/);
  },
);
