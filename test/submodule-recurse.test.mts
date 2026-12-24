import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { pushToBase } from '../src/worker/git-land.mts';
import { huntWorktree } from '../src/worker/hunt.mts';
import { PORTS } from '../src/worker/ports.mts';
import { clones, commit, git } from './clones.mts';
import { harness } from './harness.mts';
import { landedNames, useGit } from './real-git.mts';

async function repositoryWithSubmodule() {
  vi.stubEnv('GIT_CONFIG_COUNT', '1');
  vi.stubEnv('GIT_CONFIG_KEY_0', 'protocol.file.allow');
  vi.stubEnv('GIT_CONFIG_VALUE_0', 'always');
  const { repo, other } = await clones();
  const { other: dependency } = await clones();
  await git(other, 'submodule', '--quiet', 'add', dependency, 'vendor');
  await git(other, 'commit', '-qm', 'Add vendor');
  await git(other, 'push', '-q', 'origin', 'main');
  await git(repo.root, 'pull', '-q', 'origin', 'main');
  await git(repo.root, 'submodule', '--quiet', 'update', '--init');
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  return { repo, other, dependency };
}

async function recursingRepository() {
  const repository = await repositoryWithSubmodule();
  await git(repository.repo.root, 'config', 'submodule.recurse', 'true');
  return repository;
}

test('a user who sets submodule.recurse and initialised a submodule that setup leaves out gets the issue landed and done', async (t) => {
  const { repo, other } = await recursingRepository();
  const target = await harness(t, {
    root: repo.root,
    config: {
      commands: {
        setup: 'true',
        format: 'true',
        typecheck: 'true',
        lint: 'true',
        test: 'true',
        testChanged: 'test -f implementer.txt',
      },
    },
  });
  useGit(target, async () => undefined);
  const { ports } = target.context;
  ports.runCheck = PORTS.runCheck;
  const runAgent = ports.runAgent;
  ports.runAgent = async (recorder, request) => {
    const result = await runAgent(recorder, request);
    return request.name === 'qa' ? { ...result, text: 'commit: test: cover the issue' } : result;
  };

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(await landedNames(other)).toContain('implementer.txt');
});

test('a user who sets submodule.recurse and initialised a submodule gets a worktree for each hunt', async () => {
  const { repo, other } = await recursingRepository();

  await huntWorktree(repo, 'main', 'origin');
  const moved = await commit(other, 'moved.txt');
  await git(other, 'push', '-q', 'origin', 'main');

  expect((await huntWorktree(repo, 'main', 'origin')).commit).toBe(moved);
});

test('a user whose base moved a submodule finds the new submodule commit fetched after the worker prepares a hunt', async () => {
  const { repo, other, dependency } = await repositoryWithSubmodule();
  const added = await commit(dependency, 'added.txt');
  await git(dependency, 'push', '-q', 'origin', 'main');
  await git(join(other, 'vendor'), 'pull', '-q', 'origin', 'main');
  await git(other, 'commit', '-qam', 'Bump vendor');
  await git(other, 'push', '-q', 'origin', 'main');

  await huntWorktree(repo, 'main', 'origin');

  expect(await git(join(repo.root, 'vendor'), 'cat-file', '-t', added)).toBe('commit');
});

test('a user who sets push.recurseSubmodules to check has the worker refuse a push that names an unpushed submodule commit', async () => {
  const { repo, other } = await repositoryWithSubmodule();
  await git(repo.root, 'config', 'push.recurseSubmodules', 'check');
  const vendor = join(repo.root, 'vendor');
  await git(vendor, 'config', 'user.name', 't');
  await git(vendor, 'config', 'user.email', 't@t');
  await commit(vendor, 'unpushed.txt');
  await git(repo.root, 'commit', '-qam', 'Bump vendor');

  const push = await pushToBase(repo.root, 'origin', 'main');

  expect(push.pushed).toBe(false);
  await git(other, 'fetch', '-q', 'origin');
  expect(await git(other, 'log', '-1', '--format=%s', 'origin/main')).toBe('Add vendor');
});
