import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { harness, ISSUE } from './harness.mts';
import { landedFiles, landedNames, useGit } from './real-git.mts';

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

test('a user who resumes an issue stopped before its first commit keeps the implementer edits without setup output', async (t) => {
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
    config: {
      ...CONFIG,
      commands: { ...CONFIG.commands, setup: 'echo fixture > fixture.txt' },
    },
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
  const names = await landedNames(other);
  assert.ok(names.includes('kept.txt'), `kept.txt was lost; landed: ${names.join(',')}`);
  assert.equal(
    names.includes('fixture.txt'),
    false,
    `fixture.txt landed; landed: ${names.join(',')}`,
  );
});

test('a user who resumes an issue after setup committed a file that the stopped implementer edited keeps the edit', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const setup =
    'if ! test -f fixture.txt; then cp a.txt fixture.txt && git add fixture.txt && git commit -qm fixture; fi';
  const config = { commands: { ...CONFIG.commands, setup } };
  const first = await harness(t, { root: repo.root, config });
  useGit(first, async () => undefined);
  Object.assign(first.context.ports, {
    runSetup: PORTS.runSetup,
    runCheck: PORTS.runCheck,
  });
  const agent = first.context.ports.runAgent;
  first.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      await writeFile(join(request.cwd, 'fixture.txt'), 'edited by agent\n');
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
    config,
  });
  useGit(resumed, async () => undefined);
  Object.assign(resumed.context.ports, {
    runSetup: PORTS.runSetup,
    runCheck: PORTS.runCheck,
  });
  const report = await resumed.run();
  assert.equal(report.outcome, 'done', report.reason);
  const files = await landedFiles(other);
  assert.equal(files['fixture.txt'], 'edited by agent');
});

test('a user who resumes an issue whose stopped implementer edited a glob path does not land the setup commit', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const setup =
    'if ! test -f ab.txt; then cp a.txt ab.txt && git add ab.txt && git commit -qm fixture; fi';
  const config = { commands: { ...CONFIG.commands, setup } };
  const first = await harness(t, { root: repo.root, config });
  useGit(first, async () => undefined);
  Object.assign(first.context.ports, {
    runSetup: PORTS.runSetup,
    runCheck: PORTS.runCheck,
  });
  const agent = first.context.ports.runAgent;
  first.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      await writeFile(join(request.cwd, 'a*.txt'), 'edited by agent\n');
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
    config,
  });
  useGit(resumed, async () => undefined);
  Object.assign(resumed.context.ports, {
    runSetup: PORTS.runSetup,
    runCheck: PORTS.runCheck,
  });
  const report = await resumed.run();
  assert.equal(report.outcome, 'done', report.reason);
  const names = await landedNames(other);
  assert.ok(names.includes('a*.txt'), `a*.txt was lost; landed: ${names.join(',')}`);
  assert.equal(names.includes('ab.txt'), false, `ab.txt landed; landed: ${names.join(',')}`);
});
