import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { harness, ISSUE } from './harness.mts';
import { landedNames, useGit } from './real-git.mts';

const CONFIG = {
  commands: {
    setup: 'true',
    format: 'true',
    typecheck: 'true',
    lint: 'true',
    test: 'true',
  },
};

test('a user who resumes an issue stopped before its first commit keeps the uncommitted implementer edits and lands them', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const first = await harness(t, { root: repo.root, config: CONFIG });
  useGit(first, async () => undefined);
  Object.assign(first.context.ports, {
    runSetup: PORTS.runSetup,
    runCheck: PORTS.runCheck,
    pushBranch: PORTS.pushBranch,
    fastForwardBase: PORTS.fastForwardBase,
    deleteBranch: PORTS.deleteBranch,
    deleteRemoteBranch: PORTS.deleteRemoteBranch,
  });
  const agent = first.context.ports.runAgent;
  first.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      await writeFile(join(request.cwd, 'kept.txt'), 'kept\n');
      first.stopNow();
      throw new Error('The run stopped.');
    }
    return agent(recorder, request);
  };
  const stopped = await first.run();
  assert.equal(stopped.outcome, 'stopped');

  const resumed = await harness(t, {
    root: repo.root,
    saved: (await first.state())!,
    issue: ISSUE,
    config: CONFIG,
  });
  useGit(resumed, async () => undefined);
  Object.assign(resumed.context.ports, {
    runSetup: PORTS.runSetup,
    runCheck: PORTS.runCheck,
    pushBranch: PORTS.pushBranch,
    fastForwardBase: PORTS.fastForwardBase,
    deleteBranch: PORTS.deleteBranch,
    deleteRemoteBranch: PORTS.deleteRemoteBranch,
  });
  const report = await resumed.run();
  assert.equal(report.outcome, 'done', report.reason);
  assert.ok((await landedNames(other)).includes('kept.txt'), 'kept.txt was lost');
});
