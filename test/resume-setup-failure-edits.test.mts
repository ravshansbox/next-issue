import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type TestContext } from 'vitest';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { type Harness, harness, ISSUE, type Plan } from './harness.mts';
import { landedFiles, useGit } from './real-git.mts';

const COMMANDS = {
  setup: 'true',
  format: 'true',
  typecheck: 'true',
  lint: 'true',
  testChanged: 'true',
};

const WRITE_SETUP_FILES = 'echo setup > a.txt; echo junk > junk.txt';

const ANSWERED = [
  { author: 'maintainer', body: '### next-issue · Hand-over: needs help\n\nSetup failed.' },
  { author: 'maintainer', body: 'The setup is fixed, take it.' },
];

async function realRun(
  t: TestContext,
  root: string,
  setup: string,
  plan: Plan = {},
): Promise<Harness> {
  const target = await harness(t, {
    ...plan,
    root,
    config: { ...plan.config, commands: { ...COMMANDS, setup } },
  });
  useGit(target, async () => undefined);
  Object.assign(target.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  return target;
}

async function stoppedWithEdits(t: TestContext) {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const first = await realRun(t, repo.root, 'true');
  let worktree = '';
  first.context.ports.runAgent = async (_recorder, request) => {
    if (request.name === 'qa') {
      return { text: 'no-tests: no behaviour to test' } as never;
    }
    worktree = request.cwd;
    await writeFile(join(worktree, 'a.txt'), 'edited by agent\n');
    await writeFile(join(worktree, 'kept.txt'), 'kept\n');
    first.stopNow();
    throw new Error('The run stopped.');
  };
  expect((await first.run()).outcome).toBe('stopped');
  return { root: repo.root, other, worktree, saved: (await first.state())! };
}

async function expectEdits(worktree: string): Promise<void> {
  const names = await readdir(worktree);
  expect(names, 'kept.txt was lost').toContain('kept.txt');
  expect(names).not.toContain('junk.txt');
  expect(await readFile(join(worktree, 'a.txt'), 'utf8')).toBe('edited by agent\n');
  expect(await readFile(join(worktree, 'kept.txt'), 'utf8')).toBe('kept\n');
}

async function expectLandedEdits(other: string): Promise<void> {
  const files = await landedFiles(other);
  expect(files['a.txt']).toBe('edited by agent');
  expect(files['kept.txt']).toBe('kept');
  expect(Object.keys(files)).not.toContain('junk.txt');
}

for (const [ending, setup, config, reason] of [
  ['exits with an error', `${WRITE_SETUP_FILES}; exit 1`, {}, 'setup failed'],
  ['times out', `${WRITE_SETUP_FILES}; sleep 30`, { setupTimeoutMinutes: 0.02 }, 'setup timeout'],
] as const) {
  test(`a user who resumes an issue with uncommitted agent edits and whose setup command ${ending} finds the edits in the worktree after the hand-over`, async (t) => {
    const { root, worktree, saved } = await stoppedWithEdits(t);
    const resumed = await realRun(t, root, setup, { saved, config });
    const report = await resumed.run();
    expect(report.reason).toBe(reason);
    expect(report.outcome).toBe('needs-human');
    await expectEdits(worktree);
  });
}

test('a user who stops the run during setup on a resumed issue finds the agent edits in the worktree and gets them landed by the next run', async (t) => {
  const { root, other, worktree, saved } = await stoppedWithEdits(t);
  const resumed = await realRun(t, root, WRITE_SETUP_FILES, { saved });
  const runSetup = resumed.context.ports.runSetup;
  resumed.context.ports.runSetup = async (...args) => {
    const result = await runSetup(...args);
    resumed.stopNow();
    return result;
  };
  expect((await resumed.run()).outcome).toBe('stopped');
  await expectEdits(worktree);

  const next = await realRun(t, root, 'true', { saved: (await resumed.state())! });
  const report = await next.run();
  expect(report.outcome, report.reason).toBe('done');
  await expectLandedEdits(other);
});

test('a user who answers the hand-over of a failed setup on a resumed issue gets the implementer the agent edits and lands them without the setup files', async (t) => {
  const { root, other, saved } = await stoppedWithEdits(t);
  const failed = await realRun(t, root, `${WRITE_SETUP_FILES}; exit 1`, { saved });
  expect((await failed.run()).outcome).toBe('needs-human');

  const next = await realRun(t, root, 'true', {
    saved: (await failed.state())!,
    issue: ISSUE,
    thread: ANSWERED,
  });
  const runAgent = next.context.ports.runAgent;
  let seen: string | undefined;
  next.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      seen = await readFile(join(request.cwd, 'kept.txt'), 'utf8').catch(() => 'missing');
    }
    return runAgent(recorder, request);
  };
  const report = await next.run();
  expect(report.outcome, report.reason).toBe('done');
  expect(seen).toBe('kept\n');
  await expectLandedEdits(other);
});
