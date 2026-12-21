import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { harness, result } from './harness.mts';
import { landedNames, useGit } from './real-git.mts';

const ISSUE = {
  number: 7,
  title: 'Add a flag',
  body: 'Please add it.',
  createdAt: '2026-01-01T00:00:00Z',
  labels: ['status:todo'],
};

test('a user who resumes after the implementer committed and changed HEAD keeps the agent commit', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const config = {
    commands: {
      setup: 'true',
      format: 'true',
      typecheck: 'true',
      lint: 'true',
      test: 'true',
    },
  };
  const first = await harness(t, { root: repo.root, config, issue: ISSUE });
  useGit(first, async () => undefined);
  Object.assign(first.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  first.context.ports.runAgent = async (_recorder, request) => {
    if (request.name === 'implementer') {
      await writeFile(join(request.cwd, 'agent.txt'), 'agent work\n');
      await git(request.cwd, 'add', 'agent.txt');
      await git(request.cwd, 'commit', '-q', '-m', 'agent commit');
    }
    return result('commit: fix: work on issue');
  };
  const firstReport = await first.run();
  assert.equal(firstReport.reason, 'agent changed HEAD', JSON.stringify(firstReport));

  const second = await harness(t, {
    root: repo.root,
    saved: (await first.state())!,
    issue: ISSUE,
    config,
  });
  useGit(second, async () => undefined);
  Object.assign(second.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  const secondReport = await second.run();
  assert.equal(secondReport.outcome, 'done', secondReport.reason);
  const names = await landedNames(other);
  assert.ok(names.includes('agent.txt'), `agent commit lost; landed: ${names.join(',')}`);
});
