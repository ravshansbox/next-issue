import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type TestContext, test } from 'vitest';
import { PORTS } from '../src/worker/ports.mts';
import type { IssueState } from '../src/shared/state.mts';
import { clones, git } from './clones.mts';
import { type Harness, harness, ISSUE } from './harness.mts';
import { useGit } from './real-git.mts';
import { tempDir } from './temp-dir.mts';

function configFor(marker: string) {
  return {
    commands: {
      setup: [
        `if ! test -f ${JSON.stringify(marker)}; then`,
        `touch ${JSON.stringify(marker)} && exit 1;`,
        'fi',
      ].join(' '),
      format: 'true',
      typecheck: 'true',
      lint: 'true',
      testChanged: 'true',
    },
  };
}

function useRealGit(target: Harness): void {
  useGit(target, async () => undefined);
  Object.assign(target.context.ports, {
    runSetup: PORTS.runSetup,
    runCheck: PORTS.runCheck,
    pushBranch: PORTS.pushBranch,
    fastForwardBase: PORTS.fastForwardBase,
    deleteBranch: PORTS.deleteBranch,
    deleteRemoteBranch: PORTS.deleteRemoteBranch,
  });
}

async function handedOverBeforeQa(t: TestContext): Promise<{
  repo: Harness['context']['repo'];
  other: string;
  marker: string;
  saved: IssueState;
}> {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const marker = join(await tempDir(), 'setup');
  const first = await harness(t, { root: repo.root, config: configFor(marker) });
  useRealGit(first);
  expect((await first.run()).reason).toBe('setup failed');
  return { repo, other, marker, saved: (await first.state())! };
}

async function resumeToReviewer(
  t: TestContext,
  options: {
    repo: Harness['context']['repo'];
    marker: string;
    saved: IssueState;
  },
): Promise<boolean> {
  const resumed = await harness(t, {
    root: options.repo.root,
    saved: options.saved,
    issue: { ...ISSUE, labels: [] },
    config: configFor(options.marker),
    stopNowDuring: 'reviewer',
  });
  useRealGit(resumed);
  const agent = resumed.context.ports.runAgent;
  let seenAfterSetup = false;
  resumed.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      const names = (await git(options.repo.root, 'ls-tree', '--name-only', '7')).split('\n');
      seenAfterSetup = names.includes('person.txt');
    }
    return agent(recorder, request);
  };
  expect((await resumed.run()).outcome).toBe('stopped');
  return seenAfterSetup;
}

async function branchAndRemoteFiles(
  repoRoot: string,
  other: string,
): Promise<{ local: string[]; remote: string[] }> {
  const local = (await git(repoRoot, 'ls-tree', '--name-only', '7')).split('\n');
  await git(other, 'fetch', '-q', 'origin');
  const remote = (await git(other, 'ls-tree', '--name-only', 'origin/7')).split('\n');
  return { local, remote };
}

test('a person who pushes a commit to the issue branch after an early hand-over keeps it on the branch and remote after the resumed setup and backup push', async (t) => {
  const { repo, other, marker, saved } = await handedOverBeforeQa(t);
  await git(other, 'fetch', '-q', 'origin');
  await git(other, 'checkout', '-q', '-B', '7', 'origin/main');
  await writeFile(join(other, 'person.txt'), 'person\n');
  await git(other, 'add', '-A');
  await git(other, 'commit', '-q', '-m', 'person fix');
  await git(other, 'push', '-q', 'origin', '7');

  const seenAfterSetup = await resumeToReviewer(t, { repo, marker, saved });
  expect(seenAfterSetup, 'the pushed commit was lost during the resumed setup').toBe(true);
  const files = await branchAndRemoteFiles(repo.root, other);
  expect(files.local, `local branch: ${files.local.join(',')}`).toContain('person.txt');
  expect(files.remote, `remote branch: ${files.remote.join(',')}`).toContain('person.txt');
});

test('a person who commits locally on the issue branch after an early hand-over keeps the commit on the branch and remote after the resumed setup and backup push', async (t) => {
  const { repo, other, marker, saved } = await handedOverBeforeQa(t);
  await git(repo.root, 'checkout', '-q', '7');
  await writeFile(join(repo.root, 'person.txt'), 'person\n');
  await git(repo.root, 'add', '-A');
  await git(repo.root, 'commit', '-q', '-m', 'person fix');
  await git(repo.root, 'checkout', '-q', 'main');

  const seenAfterSetup = await resumeToReviewer(t, { repo, marker, saved });
  expect(seenAfterSetup, 'the local commit was lost during the resumed setup').toBe(true);
  const files = await branchAndRemoteFiles(repo.root, other);
  expect(files.local, `local branch: ${files.local.join(',')}`).toContain('person.txt');
  expect(files.remote, `remote branch: ${files.remote.join(',')}`).toContain('person.txt');
});
