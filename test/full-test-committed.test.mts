import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { harness } from './harness.mts';
import { pushBase, remoteMain, useGit, writeFiles } from './real-git.mts';

test('a user who checks generated files in the full suite sees a correctly regenerated change pass and land', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  await pushBase(other, {
    'input.txt': 'disabled\n',
    'generated.txt': 'disabled\n',
    'setup-output.txt': 'disabled\n',
  });
  const fullTest = [
    'cp input.txt generated.txt',
    'git diff --exit-code -- generated.txt setup-output.txt',
    'sh regression.sh',
  ].join(' && ');
  const target = await harness(t, {
    root: repo.root,
    qaText: 'Added a regression test.\ncommit: test: cover the enabled flag',
    config: {
      maxCiFixes: 0,
      commands: {
        setup: 'cp input.txt setup-output.txt',
        format: 'true',
        typecheck: 'true',
        lint: 'true',
        test: fullTest,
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
      const [, { cwd, name }] = args;
      if (name === 'qa') {
        await writeFiles(cwd, {
          'regression.sh': 'grep -qx enabled input.txt || { echo "flag is disabled"; exit 1; }\n',
        });
      }
      if (name === 'implementer') {
        await writeFiles(cwd, { 'input.txt': 'enabled\n', 'generated.txt': 'enabled\n' });
      }
      return runAgent(...args);
    },
  });

  const report = await target.run();
  const checks = target.events.filter(
    (event) => event.kind === 'check.output' && event.cmd === fullTest,
  );
  expect(report.outcome, `${report.reason}\n${JSON.stringify(checks)}`).toBe('done');
  expect(checks.map(({ stage, code }) => [stage, code])).toStrictEqual([
    ['qa', 1],
    ['implementer', 0],
    [undefined, 0],
  ]);
  expect(checks[0]?.output).toBe('flag is disabled\n');
  await git(other, 'checkout', '--detach', await remoteMain(other));
  expect(await readFile(join(other, 'input.txt'), 'utf8')).toBe('enabled\n');
  expect(await readFile(join(other, 'generated.txt'), 'utf8')).toBe('enabled\n');
  expect(await readFile(join(other, 'setup-output.txt'), 'utf8')).toBe('disabled\n');
});
