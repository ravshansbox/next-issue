import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type TestContext, test } from 'vitest';
import type { AgentRequest } from '../src/worker/agents.mts';
import type { Recorder } from '../src/worker/observe.mts';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import {
  APPROVE,
  changes,
  HARNESS_COMMANDS,
  type Harness,
  harness,
  type Plan,
  roles,
} from './harness.mts';
import { pushBase, remoteMain, useGit } from './real-git.mts';

test('a fixer repairing the implementer’s work gets the format output, and the harness formats and commits its fix', async (t) => {
  const target = await harness(t, { formatCodes: [1] });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'fixer', 'reviewer']);
  const prompt = target.prompts[2]!.prompt;
  expect(prompt).toMatch(
    /^You are the fixer\. The harness could not commit the implementer’s work/m,
  );
  expect(prompt).toMatch(/the format command `npm run format` failed with code 1/);
  expect(prompt).toMatch(/npm run format: syntax error in src\/a\.ts/);
  expect(prompt).not.toMatch(/git hook/);
  expect(target.landed.length).toBe(1);
});

test('a fixer whose work the format command fails on gets the format output, and the harness formats and commits its fix', async (t) => {
  const target = await harness(t, {
    verdicts: [changes('Rename it.'), APPROVE],
    formatCodes: [0, 1],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual([
    'qa',
    'implementer',
    'reviewer',
    'fixer',
    'fixer',
    'reviewer',
  ]);
  expect(target.prompts[4]!.prompt).toMatch(/the format command `npm run format` failed/);
});

test('a fixer repairing a format timeout gets the timeout named in its prompt', async (t) => {
  const target = await harness(t, {
    config: { formatTimeoutMinutes: 2 },
    formatCodes: ['timeout'],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target).slice(0, 3)).toStrictEqual(['qa', 'implementer', 'fixer']);
  expect(target.prompts[2]!.prompt).toMatch(
    /the format command `npm run format` did not finish in 2 minutes/,
  );
});

test('the worker hands the issue to a person once maxCommitFixes runs out on work the format command keeps failing on', async (t) => {
  const target = await harness(t, { config: { maxCommitFixes: 1 }, formatCodes: [1, 1] });
  const report = await target.run();
  expect(report.outcome).toBe('error');
  expect(report.reason!).toMatch(/syntax error in src\/a\.ts/);
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'fixer']);
  expect(target.labels.at(-1)?.label).toBe('status:needs-human');
  expect(target.landed).toStrictEqual([]);
});

const UPPERCASE =
  'for file in *.txt; do tr a-z A-Z < "$file" > "$file.tmp" && mv "$file.tmp" "$file"; done';

const STAMP_HEAD = 'git rev-parse HEAD > formatted.txt';

async function formatted(
  t: TestContext,
  format: string,
  plan: Partial<Plan> = {},
): Promise<{ target: Harness; other: string; reviewed: string[] }> {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const target = await harness(t, {
    root: repo.root,
    config: { commands: { ...HARNESS_COMMANDS, format } },
    ...plan,
  });
  useGit(target, (worktree) => writeFile(join(worktree, 'fixer.txt'), 'fixer\n'));
  const { ports } = target.context;
  const agent = ports.runAgent;
  const reviewed: string[] = [];
  Object.assign(ports, {
    runFormat: PORTS.runFormat,
    runAgent: async (recorder: Recorder, request: AgentRequest) => {
      if (request.name === 'reviewer') {
        reviewed.push(await git(request.cwd, 'show', 'HEAD:fixer.txt').catch(() => ''));
        reviewed.push(await git(request.cwd, 'show', 'HEAD:implementer.txt'));
      }
      return agent(recorder, request);
    },
  });
  return { target, other, reviewed };
}

test('an implementer whose code is not formatted gets its commit formatted by the format command', async (t) => {
  const { target, reviewed } = await formatted(t, UPPERCASE);
  expect((await target.run()).outcome).toBe('done');
  expect(reviewed[1]).toBe('IMPLEMENTER');
});

test('a fixer whose code is not formatted gets its commit formatted by the format command', async (t) => {
  const { target, reviewed } = await formatted(t, UPPERCASE, {
    verdicts: [changes('Rename it.'), APPROVE],
  });
  expect((await target.run()).outcome).toBe('done');
  expect(reviewed[2]).toBe('FIXER');
});

test('a user whose change lands gets the squashed commit formatted by the format command', async (t) => {
  const { target, other } = await formatted(t, STAMP_HEAD);
  const { ports } = target.context;
  const agent = ports.runAgent;
  Object.assign(ports, {
    runAgent: async (recorder: Recorder, request: AgentRequest) => {
      if (request.name === 'reviewer') {
        await pushBase(other, { 'b.txt': 'base\n' });
      }
      return agent(recorder, request);
    },
  });
  expect((await target.run()).outcome).toBe('done');
  const landed = await remoteMain(other);
  expect(await git(other, 'show', `${landed}:formatted.txt`)).toBe(
    await git(other, 'rev-parse', `${landed}^`),
  );
});

test('an implementer whose only change the format command undoes takes the no-change path', async (t) => {
  const { repo, other } = await clones();
  const target = await harness(t, {
    root: repo.root,
    config: { commands: { ...HARNESS_COMMANDS, format: 'git clean -fdq' } },
  });
  useGit(target, async () => undefined);
  const realFormat = PORTS.runFormat;
  target.context.ports.runFormat = (command, cwd, timeoutMs, tailChars) => {
    target.formats.push(command);
    return realFormat(command, cwd, timeoutMs, tailChars);
  };
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('no implementation commit');
  expect(target.formats).toStrictEqual(['git clean -fdq']);
  expect(await git(repo.root, 'rev-parse', '7')).toBe(await remoteMain(other));
});

test('an implementer that changes nothing in a base that is not formatted gets no commit and no format run', async (t) => {
  const { repo, other } = await clones();
  const target = await harness(t, { root: repo.root });
  const agent = target.context.ports.runAgent;
  useGit(target, async () => undefined);
  target.context.ports.runAgent = agent;
  const report = await target.run();
  expect(report.reason).toBe('no implementation commit');
  expect(target.formats).toStrictEqual([]);
  expect(await git(repo.root, 'rev-parse', '7')).toBe(await remoteMain(other));
});
