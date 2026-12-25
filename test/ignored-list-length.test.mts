import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { clones, git } from './clones.mts';
import { harness, result } from './harness.mts';
import { pushBase, useGit } from './real-git.mts';

const MODEL_CONTEXT_CHARS = 800_000;

async function build(worktree: string, name: string, files: number): Promise<void> {
  const folder = join(worktree, 'target/debug/build/demo/cd409108d69a2e79/out');
  await mkdir(folder, { recursive: true });
  for (let index = 0; index < files; index += 1) {
    const unit = String(index).padStart(25, '0');
    await writeFile(join(folder, `demo-cd409108d69a2e79.${unit}.${name}.rcgu.o`), '');
  }
}

test('a user whose agents rebuild into an ignored build folder gets the issue done with a review prompt that fits the model', async (t) => {
  const { repo } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  await pushBase(repo.root, { '.gitignore': 'target/\n' });
  const target = await harness(t, { root: repo.root, checkCodes: [1] });
  useGit(target, async () => undefined);
  const { ports } = target.context;
  const agent = ports.runAgent;
  const reviews: string[] = [];
  ports.runAgent = async (recorder, request) => {
    if (request.name === 'reviewer') {
      reviews.push(request.prompt);
      if (request.prompt.length > MODEL_CONTEXT_CHARS) {
        throw new Error('The reviewer agent failed: Prompt is too long');
      }
    }
    if (request.name === 'qa') {
      await build(request.cwd, 'first', 1);
      await agent(recorder, request);
      return result('commit: test: cover the flag');
    }
    if (request.name === 'implementer') {
      await build(request.cwd, 'second', 8_000);
    }
    return agent(recorder, request);
  };

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(reviews[0]!.match(/^- target\/.*$/gm)).toEqual(['- target/']);
});
