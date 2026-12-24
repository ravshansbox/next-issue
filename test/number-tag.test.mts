import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type TestContext, test } from 'vitest';
import type { AgentRequest } from '../src/worker/agents.mts';
import type { Recorder } from '../src/worker/observe.mts';
import { clones, git } from './clones.mts';
import { type Harness, harness } from './harness.mts';
import { type Files, landedFiles, pushBase, useGit } from './real-git.mts';

async function baseMovesUnderTag(
  t: TestContext,
  tag: string,
  files: Files,
  fixer: (worktree: string) => Promise<unknown> = async () => undefined,
): Promise<{ target: Harness; other: string }> {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const target = await harness(t, { root: repo.root });
  useGit(target, fixer);
  const { ports } = target.context;
  const agent = ports.runAgent;
  let moved = false;
  ports.runAgent = async (recorder: Recorder, request: AgentRequest) => {
    if (request.name === 'reviewer' && !moved) {
      moved = true;
      await pushBase(other, files);
      await git(other, 'tag', tag);
      await git(other, 'push', '-q', 'origin', `refs/tags/${tag}`);
    }
    return agent(recorder, request);
  };
  return { target, other };
}

test.for([
  { tag: '7', name: 'the number of the issue' },
  { tag: '8', name: 'another number' },
])(
  'a user whose repository has a tag named after $name gets the change landed when the base moves during the review',
  async ({ tag }, t) => {
    const { target, other } = await baseMovesUnderTag(t, tag, { 'b.txt': 'moved\n' });

    const report = await target.run();

    expect(report).toMatchObject({ outcome: 'done' });
    expect(await landedFiles(other)).toMatchObject({
      'b.txt': 'moved',
      'implementer.txt': 'implementer',
    });
  },
);

test('a user whose repository has a tag named after the number of the issue gets the conflict resolution of the fixer landed when the base conflicts with the change', async (t) => {
  const { target, other } = await baseMovesUnderTag(
    t,
    '7',
    { 'implementer.txt': 'base\n' },
    (worktree) => writeFile(join(worktree, 'implementer.txt'), 'base and implementer\n'),
  );

  const report = await target.run();

  expect(report).toMatchObject({ outcome: 'done' });
  expect(await landedFiles(other)).toMatchObject({ 'implementer.txt': 'base and implementer' });
});
