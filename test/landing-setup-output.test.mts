import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { harness } from './harness.mts';
import { landedNames, useGit } from './real-git.mts';

test('a worker checks a fixture committed by setup and lands only the issue change despite a rejecting checkout hook', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const hooks = join(repo.root, '.git', 'hooks');
  await mkdir(hooks, { recursive: true });
  await writeFile(
    join(hooks, 'post-checkout'),
    '#!/bin/sh\nif test -f fixture.txt && ! git symbolic-ref --quiet HEAD; then\n  echo "refusing detached checkout with setup fixture" >&2\n  exit 1\nfi\n',
    { mode: 0o755 },
  );
  await git(repo.root, 'config', 'core.hooksPath', hooks);
  const target = await harness(t, {
    root: repo.root,
    config: {
      commands: {
        setup: [
          'if test -f implementer.txt && ! test -f fixture.txt; then',
          'cp implementer.txt fixture.txt && git add fixture.txt && git commit -m fixture;',
          'fi',
        ].join(' '),
        format: 'true',
        typecheck: 'rm fixture.txt',
        lint: 'rm fixture.txt',
        test: 'test -f fixture.txt',
      },
    },
  });
  useGit(target, async () => undefined);
  Object.assign(target.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });

  const report = await target.run();
  const names = await landedNames(other);
  const error = target.events.find((event) => event.kind === 'issue.error');
  assert.ok(
    names.includes('implementer.txt'),
    `Worker reported ${report.outcome}; issue change did not land: ${error?.error}`,
  );
  assert.ok(!names.includes('fixture.txt'), 'Setup fixture landed on main');
});
