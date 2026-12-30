import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { AccountError } from '../src/worker/agents.mts';
import { PORTS } from '../src/worker/ports.mts';
import { clones, commit, git } from './clones.mts';
import { harness, ISSUE } from './harness.mts';
import { landedFiles, landedNames, remoteMain, useGit } from './real-git.mts';
import { tempDir } from './temp-dir.mts';
import { expect, test } from 'vitest';

const CONFIG = {
  commands: {
    setup: 'true',
    format: 'true',
    typecheck: 'true',
    lint: 'true',
    testChanged: 'true',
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
  expect(stopped.outcome).toBe('stopped');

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
  expect(report.outcome, report.reason).toBe('done');
  expect((await landedNames(other)).includes('kept.txt'), 'kept.txt was lost').toBe(true);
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
  expect(stopped.outcome).toBe('stopped');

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
  expect(report.outcome, report.reason).toBe('done');
  const names = await landedNames(other);
  expect(names.includes('kept.txt'), `kept.txt was lost; landed: ${names.join(',')}`).toBe(true);
  expect(names.includes('fixture.txt'), `fixture.txt landed; landed: ${names.join(',')}`).toBe(
    false,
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
  expect(stopped.outcome).toBe('stopped');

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
  expect(report.outcome, report.reason).toBe('done');
  const files = await landedFiles(other);
  expect(files['fixture.txt']).toBe('edited by agent');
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
  expect(stopped.outcome).toBe('stopped');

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
  expect(report.outcome, report.reason).toBe('done');
  const names = await landedNames(other);
  expect(names.includes('a*.txt'), `a*.txt was lost; landed: ${names.join(',')}`).toBe(true);
  expect(names.includes('ab.txt'), `ab.txt landed; landed: ${names.join(',')}`).toBe(false);
});

test('a user who restarts after the implementer hits a usage limit lands the submodule it staged before pausing', async (t) => {
  const dependency = await tempDir();
  await git(dependency, 'init', '-q', '-b', 'main');
  const pin = await commit(dependency, 'library.txt');
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const plan = { root: repo.root, config: CONFIG, qaText: 'no-tests: Add a vendor submodule.' };
  const first = await harness(t, plan);
  useGit(first, async () => undefined);
  const agent = first.context.ports.runAgent;
  first.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      await git(
        request.cwd,
        '-c',
        'protocol.file.allow=always',
        'submodule',
        'add',
        dependency,
        'vendor',
      );
      await writeFile(join(request.cwd, 'kept.txt'), 'kept\n');
      const unrelated = join(request.cwd, 'unrelated');
      await git(request.cwd, 'init', '-q', unrelated);
      await commit(unrelated, 'scratch.txt');
      throw new AccountError('implementer', 'rate_limit', 'You have hit your limit');
    }
    return agent(recorder, request);
  };
  await expect(first.run()).rejects.toThrow('rate_limit');

  const resumed = await harness(t, { ...plan, implementerText: ['commit: build: add vendor'] });
  useGit(resumed, async () => undefined);
  Object.assign(resumed.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  const report = await resumed.run();

  expect(report.outcome, report.reason).toBe('done');
  const landed = await remoteMain(other);
  expect(await git(other, 'show', `${landed}:.gitmodules`)).toContain('path = vendor');
  expect(await git(other, 'ls-tree', landed, 'vendor')).toBe(`160000 commit ${pin}\tvendor`);
  const names = await landedNames(other);
  expect(names).toContain('kept.txt');
  expect(names).not.toContain('unrelated');
});

test('a user who resumes an issue stopped with an unstaged submodule move lands the revision the resumed implementer checks out', async (t) => {
  const dependency = await tempDir();
  await git(dependency, 'init', '-q', '-b', 'main');
  await commit(dependency, 'library.txt');
  const intermediate = await commit(dependency, 'first.txt');
  const second = await commit(dependency, 'second.txt');
  await git(dependency, 'checkout', '-q', 'HEAD~2');
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  await git(
    repo.root,
    '-c',
    'protocol.file.allow=always',
    'submodule',
    'add',
    dependency,
    'vendor',
  );
  await git(repo.root, 'commit', '-qm', 'vendor');
  await git(repo.root, 'push', '-q', 'origin', 'main');
  const setup = 'git -c protocol.file.allow=always submodule update --init';
  const config = { commands: { ...CONFIG.commands, setup } };
  const plan = { root: repo.root, config, qaText: 'no-tests: Update the vendor submodule.' };
  const moveTo = async (cwd: string, target: string) => {
    await git(join(cwd, 'vendor'), 'checkout', '-q', target);
  };

  const first = await harness(t, plan);
  useGit(first, async () => undefined);
  Object.assign(first.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  const agent = first.context.ports.runAgent;
  first.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      await moveTo(request.cwd, intermediate);
      throw new AccountError('implementer', 'rate_limit', 'You have hit your limit');
    }
    return agent(recorder, request);
  };
  await expect(first.run()).rejects.toThrow('rate_limit');

  const resumed = await harness(t, { ...plan, implementerText: ['commit: build: update vendor'] });
  useGit(resumed, async () => undefined);
  Object.assign(resumed.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  const resumedAgent = resumed.context.ports.runAgent;
  resumed.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      await moveTo(request.cwd, second);
    }
    return resumedAgent(recorder, request);
  };
  const report = await resumed.run();

  expect(report.outcome, report.reason).toBe('done');
  const landed = await remoteMain(other);
  expect(await git(other, 'ls-tree', landed, 'vendor')).toBe(`160000 commit ${second}\tvendor`);
});

test('a user who restarts after the implementer hits a usage limit lands the revision it staged for a submodule that git is told to ignore', async (t) => {
  const dependency = await tempDir();
  await git(dependency, 'init', '-q', '-b', 'main');
  await commit(dependency, 'library.txt');
  const pin = await commit(dependency, 'first.txt');
  await git(dependency, 'checkout', '-q', 'HEAD~1');
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  await git(
    repo.root,
    '-c',
    'protocol.file.allow=always',
    'submodule',
    'add',
    dependency,
    'vendor',
  );
  await git(repo.root, 'config', '-f', '.gitmodules', 'submodule.vendor.ignore', 'all');
  await git(repo.root, 'add', '.gitmodules');
  await git(repo.root, 'commit', '-qm', 'vendor');
  await git(repo.root, 'push', '-q', 'origin', 'main');
  const setup = 'test -e vendor/.git || git -c protocol.file.allow=always submodule update --init';
  const config = { commands: { ...CONFIG.commands, setup } };
  const plan = { root: repo.root, config, qaText: 'no-tests: Update the vendor submodule.' };
  const first = await harness(t, plan);
  useGit(first, async () => undefined);
  Object.assign(first.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  const agent = first.context.ports.runAgent;
  first.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      await git(request.cwd, 'update-index', '--cacheinfo', `160000,${pin},vendor`);
      await writeFile(join(request.cwd, 'kept.txt'), 'kept\n');
      throw new AccountError('implementer', 'rate_limit', 'You have hit your limit');
    }
    return agent(recorder, request);
  };
  await expect(first.run()).rejects.toThrow('rate_limit');

  const resumed = await harness(t, { ...plan, implementerText: ['commit: build: update vendor'] });
  useGit(resumed, async () => undefined);
  Object.assign(resumed.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  const report = await resumed.run();

  expect(report.outcome, report.reason).toBe('done');
  const landed = await remoteMain(other);
  expect(await git(other, 'ls-tree', landed, 'vendor')).toBe(`160000 commit ${pin}\tvendor`);
});

test('a user who restarts after a usage limit lands a staged submodule removal that keeps the local checkout', async (t) => {
  const dependency = await tempDir();
  await git(dependency, 'init', '-q', '-b', 'main');
  await commit(dependency, 'library.txt');
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  await git(
    repo.root,
    '-c',
    'protocol.file.allow=always',
    'submodule',
    'add',
    dependency,
    'vendor',
  );
  await git(repo.root, 'commit', '-qm', 'add vendor');
  await git(repo.root, 'push', '-q', 'origin', 'main');
  const setup = 'git -c protocol.file.allow=always submodule update --init';
  const config = { commands: { ...CONFIG.commands, setup } };
  const plan = { root: repo.root, config, qaText: 'no-tests: Remove an unused dependency.' };
  const first = await harness(t, plan);
  useGit(first, async () => undefined);
  Object.assign(first.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  const agent = first.context.ports.runAgent;
  first.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      await git(request.cwd, 'rm', '--cached', 'vendor');
      await git(request.cwd, 'config', '-f', '.gitmodules', '--remove-section', 'submodule.vendor');
      throw new AccountError('implementer', 'rate_limit', 'You have hit your limit');
    }
    return agent(recorder, request);
  };
  await expect(first.run()).rejects.toThrow('rate_limit');

  const resumed = await harness(t, { ...plan, implementerText: ['commit: build: remove vendor'] });
  useGit(resumed, async () => undefined);
  Object.assign(resumed.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  const report = await resumed.run();

  const setupFailure = resumed.events.find((event) => event.kind === 'setup.fail');
  expect(report.outcome, String(setupFailure?.stderr ?? report.reason)).toBe('done');
  const landed = await remoteMain(other);
  expect(await git(other, 'show', `${landed}:.gitmodules`)).not.toContain('path = vendor');
  expect(await git(other, 'ls-tree', landed, 'vendor')).toBe('');
});

test('a user who restarts after a usage limit lands the ignored file the implementer force-added and not the one it never staged', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  await writeFile(join(repo.root, '.gitignore'), '*.log\n');
  await git(repo.root, 'add', '.gitignore');
  await git(repo.root, 'commit', '-qm', 'Ignore runtime logs');
  await git(repo.root, 'push', '-q', 'origin', 'main');
  const plan = { root: repo.root, config: CONFIG, qaText: 'no-tests: Add a sample parser input.' };
  const first = await harness(t, plan);
  useGit(first, async () => undefined);
  Object.assign(first.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  const agent = first.context.ports.runAgent;
  first.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      await writeFile(join(request.cwd, 'sample.log'), 'Sample input\n');
      await git(request.cwd, 'add', '-f', 'sample.log');
      await writeFile(join(request.cwd, 'debug.log'), 'Debug output\n');
      await writeFile(join(request.cwd, 'usage.md'), 'See sample.log for an example.\n');
      throw new AccountError('implementer', 'rate_limit', 'You have hit your limit');
    }
    return agent(recorder, request);
  };
  await expect(first.run()).rejects.toThrow('rate_limit');

  const resumed = await harness(t, {
    ...plan,
    implementerText: ['commit: docs: add parser example'],
  });
  useGit(resumed, async () => undefined);
  Object.assign(resumed.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  const report = await resumed.run();

  expect(report.outcome, report.reason).toBe('done');
  const files = await landedFiles(other);
  expect(files['usage.md']).toBe('See sample.log for an example.');
  expect(files['sample.log']).toBe('Sample input');
  expect(files['debug.log']).toBeUndefined();
});

test('a user who restarts after a usage limit lands the staged replacement of a directory with a file', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  await mkdir(join(repo.root, 'config.json'));
  await writeFile(join(repo.root, 'config.json', 'defaults.json'), '{}\n');
  await git(repo.root, 'add', 'config.json');
  await git(repo.root, 'commit', '-qm', 'Track defaults in a directory');
  await git(repo.root, 'push', '-q', 'origin', 'main');
  const plan = { root: repo.root, config: CONFIG, qaText: 'no-tests: Flatten a JSON fixture.' };
  const first = await harness(t, plan);
  useGit(first, async () => undefined);
  Object.assign(first.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  const agent = first.context.ports.runAgent;
  first.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      await git(request.cwd, 'rm', '-r', 'config.json');
      await writeFile(join(request.cwd, 'config.json'), '{"enabled": true}\n');
      await git(request.cwd, 'add', 'config.json');
      throw new AccountError('implementer', 'rate_limit', 'You have hit your limit');
    }
    return agent(recorder, request);
  };
  await expect(first.run()).rejects.toThrow('rate_limit');

  const resumed = await harness(t, {
    ...plan,
    implementerText: ['commit: chore: flatten fixture'],
  });
  useGit(resumed, async () => undefined);
  Object.assign(resumed.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  const report = await resumed.run();

  expect(report.outcome, report.reason).toBe('done');
  const files = await landedFiles(other);
  expect(files['config.json']).toBe('{"enabled": true}');
  expect(files['config.json/defaults.json']).toBeUndefined();
});
