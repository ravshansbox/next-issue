import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type TestContext } from 'vitest';
import type { Config } from '../src/shared/config.mts';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { changes, type Harness, harness, ISSUE, type Plan } from './harness.mts';
import { landedFiles, useGit, writeFiles } from './real-git.mts';

const COMMANDS = {
  setup: 'true',
  format: 'true',
  typecheck: 'true',
  lint: 'true',
  testChanged: 'true',
};

const TIMED_OUT = 'The fixer agent did not finish in 1800000 ms.';

async function realRun(
  t: TestContext,
  root: string,
  commands: Config['commands'],
  fixer: (worktree: string) => Promise<unknown>,
  plan: Plan = {},
): Promise<Harness> {
  const target = await harness(t, { ...plan, root, config: { commands } });
  useGit(target, fixer);
  Object.assign(target.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  return target;
}

async function repositories() {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  return { root: repo.root, other };
}

for (const { phase, when, commands, plan } of [
  {
    phase: 'implemented',
    when: 'while fixing the tests before the review',
    commands: { ...COMMANDS, testChanged: 'test -f fix.txt' },
    plan: {},
  },
  {
    phase: 'review',
    when: 'while fixing the review findings',
    commands: COMMANDS,
    plan: { verdicts: [changes('fix.txt is missing')] },
  },
  {
    phase: 'approved',
    when: 'while fixing a local check after the approval',
    commands: { ...COMMANDS, lint: 'test -f fix.txt' },
    plan: {},
  },
]) {
  test(`a person who retries an issue whose fixer timed out ${when} gets the edits in the kept worktree reviewed and landed without the setup files`, async (t) => {
    const { root, other } = await repositories();
    let worktree = '';
    const first = await realRun(
      t,
      root,
      commands,
      async (cwd) => {
        worktree = cwd;
        await writeFiles(cwd, { 'fix.txt': 'fixer\n' });
        throw new Error(TIMED_OUT);
      },
      plan,
    );
    const handedOver = await first.run();
    expect(handedOver.reason).toBe(TIMED_OUT);
    expect(handedOver.handedOver).toBe(true);
    expect((await first.state())?.phase).toBe(phase);
    expect(existsSync(join(worktree, 'fix.txt')), 'the hand-over kept no edits').toBe(true);

    await writeFiles(worktree, { 'person.txt': 'person\n' });

    const retry = await realRun(
      t,
      root,
      { ...commands, setup: 'echo junk > junk.txt' },
      async () => undefined,
      { saved: (await first.state())!, issue: ISSUE },
    );
    const report = await retry.run();
    expect(report.outcome, report.reason).toBe('done');
    const review = retry.prompts.find((entry) => entry.role === 'reviewer')?.prompt ?? '';
    expect(review).toMatch(/^\+fixer$/m);
    expect(review).toMatch(/^\+person$/m);
    const files = await landedFiles(other);
    expect(files).toMatchObject({ 'fix.txt': 'fixer', 'person.txt': 'person' });
    expect(Object.keys(files)).not.toContain('junk.txt');
  });
}

test('a person who retries an issue handed over with the edits of an interrupted reviewer in the kept worktree does not get them landed', async (t) => {
  const { root, other } = await repositories();
  const first = await realRun(t, root, COMMANDS, async () => undefined, {
    stopNowDuring: 'reviewer',
  });
  const runAgent = first.context.ports.runAgent;
  let worktree = '';
  first.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'reviewer') {
      worktree = request.cwd;
      await writeFiles(worktree, { 'left.txt': 'left\n' });
    }
    return runAgent(recorder, request);
  };
  expect((await first.run()).outcome).toBe('stopped');

  const failed = await realRun(t, root, COMMANDS, async () => undefined, {
    saved: (await first.state())!,
    issue: ISSUE,
  });
  failed.context.ports.discardChanges = async () => {
    throw new Error('git reset --hard failed');
  };
  expect((await failed.run()).outcome).toBe('error');
  expect(existsSync(join(worktree, 'left.txt')), 'the hand-over kept no edits').toBe(true);

  const retry = await realRun(t, root, COMMANDS, async () => undefined, {
    saved: (await failed.state())!,
    issue: ISSUE,
  });
  const report = await retry.run();
  expect(report.outcome, report.reason).toBe('done');
  expect(Object.keys(await landedFiles(other))).not.toContain('left.txt');
});
