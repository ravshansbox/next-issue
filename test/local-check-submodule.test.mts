import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PORTS } from '../src/worker/ports.mts';
import { clones, commit, git } from './clones.mts';
import { harness } from './harness.mts';
import { landedNames, useGit } from './real-git.mts';
import { tempDir } from './temp-dir.mts';

test('a user whose setup generates a file inside a submodule gets the local checks and an unrelated change lands', async (t) => {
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
