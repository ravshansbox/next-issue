import { access, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type TestContext, test } from 'vitest';
import type { AgentRequest } from '../src/worker/agents.mts';
import type { Recorder } from '../src/worker/observe.mts';
import { clones, git } from './clones.mts';
import { harness } from './harness.mts';
import { landedFiles, pushBase, remoteMain, useGit, writeFiles } from './real-git.mts';

async function failedChange(
  t: TestContext,
  later: Record<string, string>,
  fixer: (worktree: string) => Promise<unknown> = async () => undefined,
) {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  await pushBase(other, { 'settings.txt': 'timeout=1\n' });
  const target = await harness(t, {
    root: repo.root,
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
  });
  const fixes: string[] = [];
  useGit(target, async (worktree) => {
    fixes.push(worktree);
    await fixer(worktree);
  });
  const { ports } = target.context;
  const runAgent = ports.runAgent;
  ports.runAgent = async (recorder: Recorder, request: AgentRequest) => {
    if (request.name === 'implementer') {
      await writeFiles(request.cwd, { 'settings.txt': 'timeout=99\n' });
    }
    return runAgent(recorder, request);
  };
  const waitForCiChecks = ports.waitForCiChecks;
  let edited = '';
  ports.waitForCiChecks = async (...args) => {
    if (edited === '') {
      await pushBase(other, later);
      edited = await remoteMain(other);
    }
    return waitForCiChecks(...args);
  };
  return { root: repo.root, target, other, fixes, edited: () => edited };
}

const OVERLAPPING = { 'settings.txt': 'timeout=99\nretries=3\n' };

test('a user whose failed change overlaps a later edit gets the conflict resolved by the fixer, the failed change reverted and the later edit kept', async (t) => {
  const { root, target, other, fixes } = await failedChange(t, OVERLAPPING, (worktree) =>
    writeFile(join(worktree, 'settings.txt'), 'timeout=1\nretries=3\n'),
  );

  const report = await target.run();

  expect(fixes).toHaveLength(1);
  expect(report.outcome).toBe('needs-human');
  expect(report.halt).toBe(undefined);
  const files = await landedFiles(other);
  expect(files['settings.txt']).toBe('timeout=1\nretries=3');
  expect(files).not.toHaveProperty(['implementer.txt']);
  expect(target.comments.at(-1)).toMatch(/The harness reverted the change on main\./);
  const state = await target.state();
  expect(state?.reverting).toBe(undefined);
  expect(state?.reverted).toBe(undefined);
  expect(state?.halted).toBe(undefined);
  expect(state?.landed).toBe(undefined);
  expect(await git(root, 'show', '7:settings.txt')).toBe('timeout=99\nretries=3');
  expect(await git(root, 'show', '7:implementer.txt')).toBe('implementer');
});

test.for([
  { left: 'the files unmerged', fixer: async () => undefined },
  {
    left: 'conflict markers in a staged file',
    fixer: (worktree: string) => git(worktree, 'add', 'settings.txt'),
  },
])(
  'a user whose fixer leaves $left during a revert gets nothing pushed and the failed revert reported',
  async ({ fixer }, t) => {
    const { root, target, other, fixes, edited } = await failedChange(t, OVERLAPPING, fixer);

    const report = await target.run();

    expect(fixes).toHaveLength(1);
    expect(report.outcome).toBe('needs-human');
    expect(await remoteMain(other)).toBe(edited());
    const comment = target.comments.at(-1) ?? '';
    expect(comment).toMatch(/revert of the change on main failed/);
    expect(comment).not.toMatch(/The harness reverted the change on main/);
    const [worktree = ''] = fixes;
    await expect(access(worktree)).rejects.toThrow();
    expect(await git(root, 'show', '7:settings.txt')).toBe('timeout=99');
  },
);

test('a user whose fixer request times out during a revert and then fails to resolve it keeps the issue branch with its commits', async (t) => {
  let calls = 0;
  let retried = '';
  const { root, target, other, fixes, edited } = await failedChange(
    t,
    OVERLAPPING,
    async (worktree) => {
      calls += 1;
      if (calls === 1) {
        await writeFile(join(worktree, 'settings.txt'), 'half done\n');
        throw new Error('request timed out');
      }
      retried = await readFile(join(worktree, 'settings.txt'), 'utf8');
    },
  );

  await target.run();

  expect(fixes).toHaveLength(2);
  expect(retried).toContain('<<<<<<<');
  expect(await remoteMain(other)).toBe(edited());
  expect(await git(root, 'show', '7:settings.txt')).toBe('timeout=99');
  expect(await git(root, 'show', '7:implementer.txt')).toBe('implementer');
});

const EDITED_ADDITION = { 'implementer.txt': 'edited later\n' };

test('a user whose later edit touches a file the failed change added gets it resolved by the fixer and the failed change reverted', async (t) => {
  const { target, other, fixes } = await failedChange(t, EDITED_ADDITION, (worktree) =>
    rm(join(worktree, 'implementer.txt')),
  );

  await target.run();

  expect(fixes).toHaveLength(1);
  const files = await landedFiles(other);
  expect(files['settings.txt']).toBe('timeout=1');
  expect(files).not.toHaveProperty(['implementer.txt']);
  expect(target.comments.at(-1)).toMatch(/The harness reverted the change on main\./);
});

test('a user whose fixer leaves a conflicting file without markers untouched gets nothing pushed and the failed revert reported', async (t) => {
  const { target, other, fixes, edited } = await failedChange(t, EDITED_ADDITION);

  await target.run();

  expect(fixes).toHaveLength(1);
  expect(await remoteMain(other)).toBe(edited());
  expect(target.comments.at(-1)).toMatch(/revert of the change on main failed/);
});

test('a user whose failed change reverts cleanly over a later edit of another file gets it reverted without a fixer', async (t) => {
  const { target, other, fixes } = await failedChange(t, { 'a.txt': 'later\n' });

  await target.run();

  expect(fixes).toStrictEqual([]);
  const files = await landedFiles(other);
  expect(files['settings.txt']).toBe('timeout=1');
  expect(files['a.txt']).toBe('later');
  expect(target.comments.at(-1)).toMatch(/The harness reverted the change on main\./);
});
