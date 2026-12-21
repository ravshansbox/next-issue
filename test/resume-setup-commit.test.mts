import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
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
      test: 'true',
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
  assert.equal(firstReport.outcome, 'stopped');
  const second = await harness(t, {
    root: repo.root,
    saved: (await first.state())!,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    config,
  });
  useGit(second, async () => undefined);
  Object.assign(second.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  const secondReport = await second.run();
  assert.equal(secondReport.outcome, 'done', secondReport.reason);
  const names = await landedNames(other);
  assert.equal(names.includes('fixture.txt'), false, `landed: ${names.join(',')}`);
});

test('a worker whose first setup commits a fixture on a fresh issue lands the fixture with the issue change', async (t) => {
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
      test: 'true',
    },
  };
  const target = await harness(t, { root: repo.root, config });
  useGit(target, async () => undefined);
  Object.assign(target.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  const report = await target.run();
  assert.equal(report.outcome, 'done', report.reason);
  const names = await landedNames(other);
  assert.equal(names.includes('fixture.txt'), true, `landed: ${names.join(',')}`);
});
