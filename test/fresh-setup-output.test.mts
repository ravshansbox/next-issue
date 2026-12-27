import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type TestContext, test } from 'vitest';
import type { AgentRequest } from '../src/worker/agents.mts';
import type { Recorder } from '../src/worker/observe.mts';
import { must } from '../src/shared/exec.mts';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { type Harness, harness, ISSUE, type Plan } from './harness.mts';
import { type Files, landedFiles, useGit } from './real-git.mts';

const FLAGS = ['--offline', '--ignore-scripts', '--no-audit', '--no-fund'];

async function staleLockfile(
  t: TestContext,
  plan: Plan,
): Promise<{ target: Harness; other: string; before: Files }> {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  await writeFile(join(other, 'package.json'), '{"name":"tool","version":"1.0.0"}\n');
  await must('npm', ['install', ...FLAGS], { cwd: other });
  await writeFile(join(other, 'package.json'), '{"name":"tool","version":"1.0.1"}\n');
  await git(other, 'add', '-A');
  await git(other, 'commit', '-qm', 'release 1.0.1');
  await git(other, 'push', '-q', 'origin', 'main');
  const before = await landedFiles(other);
  const target = await harness(t, {
    root: repo.root,
    config: {
      commands: {
        setup: ['npm', 'install', ...FLAGS].join(' '),
        format: 'true',
        typecheck: 'true',
        lint: 'true',
        testChanged: 'test ! -f qa.txt || test -f implementer.txt',
      },
    },
    ...plan,
  });
  return { target, other, before };
}

test('a user whose npm install setup rewrites a stale lockfile on a fresh issue gets only the issue change landed', async (t) => {
  const { target, other, before } = await staleLockfile(t, {
    qaText: 'commit: test: cover the flag',
  });
  useGit(target, async () => undefined);
  Object.assign(target.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(await landedFiles(other)).toStrictEqual({
    ...before,
    'implementer.txt': 'implementer',
    'qa.txt': 'qa',
  });
});

test('a user whose fresh issue is already done and whose npm install setup rewrites a stale lockfile gets the issue closed with nothing landed', async (t) => {
  const { target, other, before } = await staleLockfile(t, {
    issue: { ...ISSUE, labels: ['status:todo', 'no-failing-test'] },
    implementerText: ['done: a.txt holds the flag already'],
  });
  const { ports } = target.context;
  const agent = ports.runAgent;
  useGit(target, async () => undefined);
  Object.assign(ports, {
    runSetup: PORTS.runSetup,
    runCheck: PORTS.runCheck,
    runAgent: (recorder: Recorder, request: AgentRequest) => agent(recorder, request),
  });

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(await landedFiles(other)).toStrictEqual(before);
});
