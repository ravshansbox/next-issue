import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { harness } from './harness.mts';
import { landedNames, useGit } from './real-git.mts';
import { until } from './helpers.mts';
import { tempDir } from './temp-dir.mts';

const ISSUE = {
  number: 7,
  title: 'Add a flag',
  body: 'Please add it.',
  createdAt: '2026-01-01T00:00:00Z',
  labels: [],
};

test('a user who stops a run during the landing setup after it commits a fixture gets only the issue change landed', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const started = join(await tempDir(), 'started');
  const config = {
    commands: {
      setup: [
        'if test -f implementer.txt && ! test -f fixture.txt; then',
        'cp implementer.txt fixture.txt && git add fixture.txt && git commit -qm fixture && touch',
        JSON.stringify(started),
        '&& sleep 30;',
        'fi',
      ].join(' '),
      format: 'true',
      typecheck: 'true',
      lint: 'true',
      test: 'true',
    },
  };
  const first = await harness(t, { root: repo.root, config });
  useGit(first, async () => undefined);
  Object.assign(first.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  const running = first.run();
  await until(() => existsSync(started), 'the landing setup to commit its fixture');
  first.stopNow();
  const report = await running;
  assert.equal(report.outcome, 'stopped');

  const next = await harness(t, {
    root: repo.root,
    saved: (await first.state())!,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    config,
  });
  useGit(next, async () => undefined);
  Object.assign(next.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  const second = await next.run();
  assert.equal(second.outcome, 'done', second.reason);
  const names = await landedNames(other);
  assert.equal(names.includes('fixture.txt'), false, `landed: ${names.join(',')}`);
});
