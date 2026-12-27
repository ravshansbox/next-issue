import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { harness } from './harness.mts';
import { landedNames, useGit } from './real-git.mts';
import { tempDir } from './temp-dir.mts';

const ISSUE = {
  number: 7,
  title: 'Add a flag',
  body: 'Please add it.',
  createdAt: '2026-01-01T00:00:00Z',
  labels: [],
};

test('a user who resumes an issue in review after setup commits a fixture gets only the issue change landed', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const marker = join(await tempDir(), 'marker');
  const config = {
    commands: {
      setup: [
        `if ! test -f ${JSON.stringify(marker)}; then touch ${JSON.stringify(marker)}; exit 0; fi;`,
        'if ! test -f fixture.txt; then cp a.txt fixture.txt && git add fixture.txt && git commit -qm fixture; fi',
      ].join(' '),
      format: 'true',
      typecheck: 'true',
      lint: 'true',
      testChanged: 'true',
    },
  };
  const first = await harness(t, {
    root: repo.root,
    config,
    stopNowDuring: 'reviewer',
  });
  useGit(first, async () => undefined);
  Object.assign(first.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  const firstReport = await first.run();
  expect(firstReport.outcome).toBe('stopped');
  const second = await harness(t, {
    root: repo.root,
    saved: (await first.state())!,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    config,
  });
  useGit(second, async () => undefined);
  Object.assign(second.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  const secondReport = await second.run();
  expect(secondReport.outcome, secondReport.reason).toBe('done');
  const names = await landedNames(other);
  expect(names.includes('fixture.txt'), `landed: ${names.join(',')}`).toBe(false);
});

test('a user whose first setup commits a fixture on a fresh issue gets only the issue change landed', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const config = {
    commands: {
      setup: [
        'if ! test -f fixture.txt; then',
        'cp a.txt fixture.txt && git add fixture.txt && git commit -qm fixture;',
        'fi',
      ].join(' '),
      format: 'true',
      typecheck: 'true',
      lint: 'true',
      testChanged: 'true',
    },
  };
  const target = await harness(t, { root: repo.root, config });
  useGit(target, async () => undefined);
  Object.assign(target.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  const report = await target.run();
  expect(report.outcome, report.reason).toBe('done');
  const names = await landedNames(other);
  expect(names.includes('fixture.txt'), `landed: ${names.join(',')}`).toBe(false);
  expect(names).toContain('implementer.txt');
});

test('a user who resumes an issue from a state file holding `setupBase` and `setupHead` gets only the issue change landed, without the old setup commit', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const first = await harness(t, { root: repo.root, stopNowDuring: 'implementer' });
  useGit(first, async () => undefined);
  const agent = first.context.ports.runAgent;
  let worktree = '';
  first.context.ports.runAgent = (recorder, request) => {
    worktree = request.cwd;
    return agent(recorder, request);
  };
  const firstReport = await first.run();
  expect(firstReport.outcome).toBe('stopped');
  const setupBase = await git(worktree, 'rev-parse', 'HEAD');
  await writeFile(join(worktree, 'fixture.txt'), 'fixture\n');
  await git(worktree, 'add', 'fixture.txt');
  await git(worktree, 'commit', '-qm', 'fixture');
  const setupHead = await git(worktree, 'rev-parse', 'HEAD');
  const second = await harness(t, {
    root: repo.root,
    saved: { ...(await first.state())!, setupBase, setupHead },
    issue: { ...ISSUE, labels: ['status:in-progress'] },
  });
  useGit(second, async () => undefined);
  const secondReport = await second.run();
  expect(secondReport.outcome, secondReport.reason).toBe('done');
  const names = await landedNames(other);
  expect(names).toContain('implementer.txt');
  expect(names).not.toContain('fixture.txt');
});
