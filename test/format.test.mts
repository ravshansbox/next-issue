import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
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
  assert.equal(report.outcome, 'done');
  assert.deepEqual(roles(target), ['implementer', 'fixer', 'reviewer']);
  const prompt = target.prompts[1]!.prompt;
  assert.match(prompt, /^You are the fixer\. The harness could not commit the implementer’s work/m);
  assert.match(prompt, /the format command `npm run format` failed with code 1/);
  assert.match(prompt, /npm run format: syntax error in src\/a\.ts/);
  assert.doesNotMatch(prompt, /git hook/);
  assert.equal(target.landed.length, 1);
});

test('a fixer whose work the format command fails on gets the format output, and the harness formats and commits its fix', async (t) => {
  const target = await harness(t, {
    verdicts: [changes('Rename it.'), APPROVE],
    formatCodes: [0, 1],
  });
  const report = await target.run();
  assert.equal(report.outcome, 'done');
  assert.deepEqual(roles(target), ['implementer', 'reviewer', 'fixer', 'fixer', 'reviewer']);
  assert.match(target.prompts[3]!.prompt, /the format command `npm run format` failed/);
});

test('a fixer repairing a format timeout gets the timeout named in its prompt', async (t) => {
  const target = await harness(t, {
    config: { formatTimeoutMinutes: 2 },
    formatCodes: ['timeout'],
  });
  const report = await target.run();
  assert.equal(report.outcome, 'done');
  assert.deepEqual(roles(target).slice(0, 2), ['implementer', 'fixer']);
  assert.match(
    target.prompts[1]!.prompt,
    /the format command `npm run format` did not finish in 2 minutes/,
  );
});

test('the worker hands the issue to a person once maxCommitFixes runs out on work the format command keeps failing on', async (t) => {
  const target = await harness(t, { config: { maxCommitFixes: 1 }, formatCodes: [1, 1] });
  const report = await target.run();
  assert.equal(report.outcome, 'error');
  assert.match(report.reason!, /syntax error in src\/a\.ts/);
  assert.deepEqual(roles(target), ['implementer', 'fixer']);
  assert.equal(target.labels.at(-1)?.label, 'status:needs-human');
  assert.deepEqual(target.landed, []);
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
  assert.equal((await target.run()).outcome, 'done');
  assert.equal(reviewed[1], 'IMPLEMENTER');
});

test('a fixer whose code is not formatted gets its commit formatted by the format command', async (t) => {
  const { target, reviewed } = await formatted(t, UPPERCASE, {
    verdicts: [changes('Rename it.'), APPROVE],
  });
  assert.equal((await target.run()).outcome, 'done');
  assert.equal(reviewed[2], 'FIXER');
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
  assert.equal((await target.run()).outcome, 'done');
  const landed = await remoteMain(other);
  assert.equal(
    await git(other, 'show', `${landed}:formatted.txt`),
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
  assert.equal(report.outcome, 'needs-human');
  assert.equal(report.reason, 'no implementation commit');
  assert.deepEqual(target.formats, ['git clean -fdq']);
  assert.equal(await git(repo.root, 'rev-parse', '7'), await remoteMain(other));
});

test('an implementer that changes nothing in a base that is not formatted gets no commit and no format run', async (t) => {
  const { repo, other } = await clones();
  const target = await harness(t, { root: repo.root });
  const agent = target.context.ports.runAgent;
  useGit(target, async () => undefined);
  target.context.ports.runAgent = agent;
  const report = await target.run();
  assert.equal(report.reason, 'no implementation commit');
  assert.deepEqual(target.formats, []);
  assert.equal(await git(repo.root, 'rev-parse', '7'), await remoteMain(other));
});
