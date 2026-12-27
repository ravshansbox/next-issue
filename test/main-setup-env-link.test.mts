import { appendFile, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { harness } from './harness.mts';
import { useGit } from './real-git.mts';

test('a user whose setup links the ignored .env of the main worktree into each issue worktree keeps that .env when a change lands', async (t) => {
  const { repo } = await clones();
  const root = await realpath(repo.root);
  await git(root, 'config', 'user.name', 't');
  await git(root, 'config', 'user.email', 't@t');
  await appendFile(join(root, '.git', 'info', 'exclude'), '\n.env\n');
  await writeFile(join(root, '.env'), 'API_KEY=secret\n');
  const seen: string[] = [];
  const target = await harness(t, {
    root,
    config: {
      commands: {
        setup: 'ln -sf ../../.env .env',
        format: 'true',
        typecheck: 'true',
        lint: 'true',
        testChanged: 'true',
      },
    },
  });
  useGit(target, async () => undefined);
  Object.assign(target.context.ports, {
    fastForwardBase: PORTS.fastForwardBase,
    runSetup: async (...args: Parameters<typeof PORTS.runSetup>) => {
      const result = await PORTS.runSetup(...args);
      if (args[1] !== root) {
        seen.push(await readFile(join(args[1], '.env'), 'utf8'));
      }
      return result;
    },
  });

  expect((await target.run()).outcome).toBe('done');

  expect(new Set(seen)).toStrictEqual(new Set(['API_KEY=secret\n']));
  expect(await readFile(join(root, '.env'), 'utf8')).toBe('API_KEY=secret\n');
});
