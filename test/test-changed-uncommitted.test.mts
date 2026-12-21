import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { harness } from './harness.mts';
import { useGit } from './real-git.mts';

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
        test: 'true',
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
  assert.equal(report.outcome, 'needs-human');
  assert.deepEqual(target.landed, []);
});
