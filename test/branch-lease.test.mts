import { expect, type TestContext, test } from 'vitest';
import { deleteRemoteBranch } from '../src/shared/git.mts';
import type { AgentRequest } from '../src/worker/agents.mts';
import { pushBranch } from '../src/worker/git-land.mts';
import type { Recorder } from '../src/worker/observe.mts';
import { clones, commit, git } from './clones.mts';
import { changes, type Harness, harness, type Plan } from './harness.mts';
import { landedNames, useGit } from './real-git.mts';

test('a person who pushes a commit to branch 7 during a run keeps it on the remote after a full fetch and after the landing, and the worker logs the refused push and kept branch and still lands the issue', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const target = await harness(t, { root: repo.root });
  useGit(target, async () => undefined);
  const { ports } = target.context;
  const agent = ports.runAgent;
  let personal = '';
  Object.assign(ports, {
    deleteRemoteBranch,
    pushBranch,
    runAgent: async (recorder: Recorder, request: AgentRequest) => {
      if (request.name === 'reviewer') {
        await git(other, 'fetch', '-q', 'origin');
        await git(other, 'checkout', '-q', '-B', '7', 'origin/7');
        personal = await commit(other, 'person.txt');
        await git(other, 'push', '-q', 'origin', '7');
        await git(repo.root, 'fetch', '-q', '--prune', 'origin');
      }
      return agent(recorder, request);
    },
  });
  expect((await target.run()).outcome).toBe('done');
  expect(await git(other, 'ls-remote', 'origin', 'refs/heads/7')).toBe(`${personal}\trefs/heads/7`);
  const failures = target.events.filter((record) => record.kind === 'branch.push-fail');
  expect(failures.length).toBe(1);
  expect(String(failures[0]!.error)).toMatch(/stale info/);
  expect(target.events.some((record) => record.kind === 'branch.remote-kept')).toBeTruthy();
});

async function resumeAfterPersonalPush(
  t: TestContext,
  stopped: Partial<Plan>,
): Promise<{ resumed: Harness; other: string; personal: string }> {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const first = await harness(t, { root: repo.root, ...stopped });
  useGit(first, async () => undefined);
  Object.assign(first.context.ports, { pushBranch });
  expect((await first.run()).outcome).toBe('stopped');
  await git(other, 'fetch', '-q', 'origin');
  await git(other, 'checkout', '-q', '-B', '7', 'origin/7');
  const personal = await commit(other, 'person.txt');
  await git(other, 'push', '-q', 'origin', '7');
  const resumed = await harness(t, { root: repo.root, saved: await first.state() });
  useGit(resumed, async () => undefined);
  Object.assign(resumed.context.ports, { pushBranch });
  expect((await resumed.run()).outcome).toBe('done');
  return { resumed, other, personal };
}

test('a worker that resumes an issue after a person pushed a commit on top of its branch push lands that commit and backs up its later commits without a refused push', async (t) => {
  const { resumed, other } = await resumeAfterPersonalPush(t, {
    stopNowDuring: 'fixer',
    verdicts: [changes('The count is wrong.')],
  });
  expect(resumed.events.filter((record) => record.kind === 'branch.push-fail')).toStrictEqual([]);
  expect((await landedNames(other)).includes('person.txt')).toBeTruthy();
});

test('a worker that resumes a stopped review after a person pushed to branch 7 leaves that commit on the remote', async (t) => {
  const { resumed, other, personal } = await resumeAfterPersonalPush(t, {
    stopNowDuring: 'reviewer',
  });
  expect(await git(other, 'ls-remote', 'origin', 'refs/heads/7')).toBe(`${personal}\trefs/heads/7`);
  const failures = resumed.events.filter((record) => record.kind === 'branch.push-fail');
  expect(String(failures[0]!.error)).toMatch(/stale info/);
});
