import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { PORTS } from '../src/worker/ports.mts';
import { clones, commit, git } from './clones.mts';
import { harness } from './harness.mts';
import { landedNames, useGit } from './real-git.mts';
import { tempDir } from './temp-dir.mts';

async function toolFolder(home: string, name: string): Promise<string> {
  const folder = join(home, name);
  await mkdir(folder);
  const tool = join(folder, 'project-python');
  await writeFile(tool, `#!/bin/sh\necho ${name}\n`);
  await chmod(tool, 0o755);
  return folder;
}

test('a user whose login profile puts another version of a tool first gets the issue landed with the version of their own PATH in setup and checks', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  await writeFile(join(other, '.gitignore'), '.venv\n');
  await commit(other, 'b.txt');
  await git(other, 'add', '.gitignore');
  await git(other, 'commit', '-qm', 'ignore the environment');
  await git(other, 'push', '-q', 'origin', 'main');
  const home = await tempDir();
  const system = await toolFolder(home, 'system');
  const chosen = await toolFolder(home, 'chosen');
  await writeFile(join(home, '.bash_profile'), `export PATH="${system}${delimiter}$PATH"\n`);
  vi.stubEnv('HOME', home);
  vi.stubEnv('PATH', `${chosen}${delimiter}${process.env.PATH}`);
  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const target = await harness(t, {
    root: repo.root,
    config: {
      commands: {
        setup: 'project-python > .venv',
        format: 'true',
        typecheck: 'echo "setup used $(cat .venv)"; test "$(cat .venv)" = "$(project-python)"',
        lint: 'true',
        testChanged: 'true',
      },
    },
  });
  useGit(target, async () => undefined);
  Object.assign(target.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });

  const report = await target.run();

  expect(report.outcome, target.comments.at(-1)).toBe('done');
  expect(await landedNames(other)).toContain('implementer.txt');
});
