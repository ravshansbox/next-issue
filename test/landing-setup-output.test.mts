import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { harness } from './harness.mts';
import { landedNames, useGit } from './real-git.mts';
import { tempDir } from './temp-dir.mts';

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
  const marker = join(await tempDir(), 'after-merge');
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
        test: `test ! -f ${marker} || test -f fixture.txt`,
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
        await writeFile(marker, '');
      }
      return result;
    },
    runCheck: PORTS.runCheck,
  });

  const report = await target.run();
  const names = await landedNames(other);
  const error = target.events.find((event) => event.kind === 'issue.error');
  expect(
    names.includes('implementer.txt'),
    `Worker reported ${report.outcome}; issue change did not land: ${error?.error}`,
  ).toBeTruthy();
  expect(!names.includes('fixture.txt'), 'Setup fixture landed on main').toBeTruthy();
});
