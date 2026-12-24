import { expect, test } from 'vitest';
import type { AgentRequest } from '../src/worker/agents.mts';
import type { Recorder } from '../src/worker/observe.mts';
import { clones, git } from './clones.mts';
import { harness } from './harness.mts';
import { landedFiles, pushBase, useGit } from './real-git.mts';

test('a user with merge.ff set to only whose base moves during the review gets the change landed on the new base', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  await git(repo.root, 'config', 'merge.ff', 'only');
  const target = await harness(t, { root: repo.root });
  useGit(target, async () => undefined);
  const { ports } = target.context;
  const agent = ports.runAgent;
  ports.runAgent = async (recorder: Recorder, request: AgentRequest) => {
    if (request.name === 'reviewer') {
      await pushBase(other, { 'b.txt': 'moved\n' });
    }
    return agent(recorder, request);
  };
  const report = await target.run();
  expect(report.reason).toBe(undefined);
  expect(report.outcome).toBe('done');
  expect(await landedFiles(other)).toMatchObject({
    'b.txt': 'moved',
    'implementer.txt': 'implementer',
  });
});
