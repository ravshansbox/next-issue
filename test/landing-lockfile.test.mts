import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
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
        lint: command,
        testChanged: 'true',
      },
    },
  });
  useGit(target, async () => undefined);
  const ports = target.context.ports;
  const runAgent = ports.runAgent;
  let checks = 0;
  Object.assign(ports, {
    runCheck: async (command: string, cwd: string, timeoutMs: number, tailChars?: number) => {
      checks += 1;
      return checks === 1
        ? { code: 0, output: '', timedOut: false }
        : PORTS.runCheck(command, cwd, timeoutMs, tailChars);
    },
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
  expect(
    cleanInstall.code,
    `Worker reported ${report.outcome}; npm ci on main failed:\n${cleanInstall.stderr.split('\n').slice(0, 7).join('\n')}`,
  ).toBe(0);
  expect(await git(other, 'rev-parse', 'HEAD')).toBe(base);
  expect(report.outcome).toBe('needs-human');
  const handOver = target.comments.at(-1)!;
  expect(handOver.includes(`The local check \`${command}\` failed with code 1.`)).toBeTruthy();
});
