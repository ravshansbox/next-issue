import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { must, run } from '../src/shared/exec.mts';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { harness } from './harness.mts';
import { useGit } from './real-git.mts';

const FLAGS = ['--offline', '--ignore-scripts', '--no-audit', '--no-fund'];

test('a worker rejects a stale lockfile even when setup commits a repair and leaves the base unchanged', async (t) => {
  const { repo, other } = await clones();
  await mkdir(join(other, 'dependency'));
  await writeFile(
    join(other, 'dependency/package.json'),
    '{"name":"local-dep","version":"1.0.0"}\n',
  );
  await writeFile(join(other, 'package.json'), '{"name":"test-project","version":"1.0.0"}\n');
  await writeFile(join(other, '.gitignore'), 'node_modules/\n');
  await must('npm', ['install', ...FLAGS], { cwd: other });
  await git(other, 'add', '-A');
  await git(other, 'commit', '-qm', 'add npm project');
  await git(other, 'push', '-q', 'origin', 'main');
  const base = await git(other, 'rev-parse', 'HEAD');
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');

  const command = ['npm', 'ci', ...FLAGS].join(' ');
  const target = await harness(t, {
    root: repo.root,
    config: {
      maxCiFixes: 0,
      commands: {
        setup: [
          ['npm', 'install', ...FLAGS].join(' '),
          'if ! git diff --quiet -- package-lock.json; then git commit -m repair -- package-lock.json; fi',
        ].join(' && '),
        format: 'true',
        typecheck: 'true',
        lint: 'true',
        test: command,
      },
    },
  });
  useGit(target, async () => undefined);
  const ports = target.context.ports;
  const runAgent = ports.runAgent;
  Object.assign(ports, {
    runCheck: PORTS.runCheck,
    runSetup: PORTS.runSetup,
    runAgent: (async (log, request) => {
      if (request.name === 'implementer') {
        await must('npm', ['pkg', 'set', 'dependencies.local-dep=file:dependency'], {
          cwd: request.cwd,
        });
      }
      return runAgent(log, request);
    }) satisfies typeof runAgent,
  });

  const report = await target.run();
  await git(other, 'pull', '-q', '--ff-only');
  const cleanInstall = await run('npm', ['ci', ...FLAGS], { cwd: other });
  assert.equal(
    cleanInstall.code,
    0,
    `Worker reported ${report.outcome}; npm ci on main failed:\n${cleanInstall.stderr.split('\n').slice(0, 7).join('\n')}`,
  );
  assert.equal(await git(other, 'rev-parse', 'HEAD'), base);
  assert.equal(report.outcome, 'needs-human');
  const handOver = target.comments.at(-1)!;
  assert.ok(handOver.includes(`The local check \`${command}\` failed with code 1.`));
});
