import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { harness } from './harness.mts';
import { landedFiles, useGit } from './real-git.mts';
import { tempDir } from './temp-dir.mts';

const commands = (setup: string) => ({
  commands: {
    setup,
    format: 'true',
    typecheck: 'true',
    lint: 'true',
    test: 'true',
  },
});

const ISSUE = {
  number: 7,
  title: 'Add a flag',
  body: 'Please add it.',
  createdAt: '2026-01-01T00:00:00Z',
  labels: [],
};

test('a user who retries after a setup failure that committed a fixture gets only the issue change landed', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const failed = join(await tempDir(), 'failed');
  const config = commands(
    [
      `if test -f implementer.txt && ! test -f ${JSON.stringify(failed)}; then`,
      `touch ${JSON.stringify(failed)} && cp implementer.txt fixture.txt && git add fixture.txt && git commit -qm fixture && exit 1;`,
      'fi',
    ].join(' '),
  );
  const first = await harness(t, { root: repo.root, config });
  useGit(first, async () => undefined);
  Object.assign(first.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  const report = await first.run();
  assert.equal(report.reason, 'setup failed');

  const next = await harness(t, {
    root: repo.root,
    saved: (await first.state())!,
    issue: ISSUE,
    config,
  });
  useGit(next, async () => undefined);
  Object.assign(next.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  const second = await next.run();
  assert.equal(second.outcome, 'done');
  assert.equal('fixture.txt' in (await landedFiles(other)), false);
});

test('a user who retries after the setup before local checks failed with a commit gets only the issue change landed', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const count = join(await tempDir(), 'count');
  const config = commands(
    [
      `n=$(cat ${JSON.stringify(count)} 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > ${JSON.stringify(count)};`,
      'if test "$n" -eq 3 && test -f implementer.txt; then',
      'cp implementer.txt fixture.txt && git add fixture.txt && git commit -qm fixture && exit 1;',
      'fi',
    ].join(' '),
  );
  const first = await harness(t, { root: repo.root, config });
  useGit(first, async () => undefined);
  Object.assign(first.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  const report = await first.run();
  assert.equal(report.reason, 'setup failed');

  const next = await harness(t, {
    root: repo.root,
    saved: (await first.state())!,
    issue: ISSUE,
    config,
  });
  useGit(next, async () => undefined);
  Object.assign(next.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  const second = await next.run();
  assert.equal(second.outcome, 'done');
  assert.equal('fixture.txt' in (await landedFiles(other)), false);
});
