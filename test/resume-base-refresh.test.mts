import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type TestContext } from 'vitest';
import { hunter, huntWorktree } from '../src/worker/hunt.mts';
import { PORTS } from '../src/worker/ports.mts';
import { clones, commit, git } from './clones.mts';
import { harness, ISSUE, result, roles, type Harness } from './harness.mts';
import { landedFiles, pushBase, remoteMain, useGit } from './real-git.mts';

const CONFIG = {
  commands: {
    setup: 'true',
    format: 'true',
    typecheck: 'true',
    lint: 'true',
    testChanged: 'true',
  },
};

function useRealGit(target: Harness): void {
  useGit(target, async () => undefined);
  Object.assign(target.context.ports, {
    runSetup: PORTS.runSetup,
    runCheck: PORTS.runCheck,
    runFormat: PORTS.runFormat,
    pushBranch: PORTS.pushBranch,
    fastForwardBase: PORTS.fastForwardBase,
    deleteBranch: PORTS.deleteBranch,
    deleteRemoteBranch: PORTS.deleteRemoteBranch,
  });
}

async function initClones(): Promise<{ repo: Harness['context']['repo']; other: string }> {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  return { repo, other };
}

function expectRefreshGuidance(prompt: string): void {
  expect(prompt).toMatch(/revalidat|re-?check/i);
  expect(prompt).toMatch(/assumption/i);
  expect(prompt).toMatch(/reproduction/i);
  expect(prompt).toMatch(/remaining work|remaining task/i);
  expect(prompt).toMatch(/whether the (problem|issue|bug) still exists/i);
  expect(prompt).toMatch(/current conventions/i);
}

test('a user who resumes an issue after the base changed sees the implementer get the new change and keeps its uncommitted edits', async (t) => {
  const { repo, other } = await initClones();
  const first = await harness(t, { root: repo.root, config: CONFIG, stopNowDuring: 'implementer' });
  useRealGit(first);
  expect((await first.run()).outcome).toBe('stopped');

  await pushBase(other, { 'framework.txt': 'a\n' });
  const resumed = await harness(t, {
    root: repo.root,
    saved: (await first.state())!,
    issue: ISSUE,
    config: CONFIG,
  });
  useRealGit(resumed);
  const agent = resumed.context.ports.runAgent;
  let seenBase: string | undefined;
  resumed.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      seenBase = await readFile(join(request.cwd, 'framework.txt'), 'utf8').catch(() => undefined);
    }
    return agent(recorder, request);
  };

  const report = await resumed.run();
  expect(report.outcome, report.reason).toBe('done');
  expect(seenBase).toBe('a\n');
  const prompt = resumed.prompts.find((entry) => entry.role === 'implementer')!.prompt;
  expect(prompt).toContain('framework.txt');
  expectRefreshGuidance(prompt);
  const files = await landedFiles(other);
  expect(files['framework.txt']?.trim()).toBe('a');
  expect(files['implementer.txt']?.trim()).toBe('implementer');
});

test('a user whose git config sets diff.external resumes an issue after the base changed and the implementer gets the patch of the base change', async (t) => {
  const { repo, other } = await initClones();
  await git(repo.root, 'config', 'diff.external', 'echo');
  const first = await harness(t, { root: repo.root, config: CONFIG, stopNowDuring: 'implementer' });
  useRealGit(first);
  expect((await first.run()).outcome).toBe('stopped');

  await pushBase(other, { 'framework.txt': 'a\n' });
  const resumed = await harness(t, {
    root: repo.root,
    saved: (await first.state())!,
    issue: ISSUE,
    config: CONFIG,
  });
  useRealGit(resumed);

  const report = await resumed.run();
  expect(report.outcome, report.reason).toBe('done');
  const prompt = resumed.prompts.find((entry) => entry.role === 'implementer')!.prompt;
  expect(prompt).toContain('+++ b/framework.txt');
});

test('a user who resumes an issue in review after the base changed sees the reviewer get the new change and lands both changes', async (t) => {
  const { repo, other } = await initClones();
  const first = await harness(t, {
    root: repo.root,
    config: CONFIG,
    stopNowDuring: 'reviewer',
  });
  useRealGit(first);
  expect((await first.run()).outcome).toBe('stopped');

  await pushBase(other, { 'framework.txt': 'a\n' });
  const resumed = await harness(t, {
    root: repo.root,
    saved: (await first.state())!,
    issue: ISSUE,
    config: CONFIG,
  });
  useRealGit(resumed);
  const agent = resumed.context.ports.runAgent;
  let seenBase: string | undefined;
  resumed.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'reviewer') {
      seenBase = await readFile(join(request.cwd, 'framework.txt'), 'utf8').catch(() => undefined);
    }
    return agent(recorder, request);
  };

  const report = await resumed.run();
  expect(report.outcome, report.reason).toBe('done');
  expect(seenBase).toBe('a\n');
  const prompt = resumed.prompts.find((entry) => entry.role === 'reviewer')!.prompt;
  expect(prompt).toContain('framework.txt');
  expectRefreshGuidance(prompt);
  const files = await landedFiles(other);
  expect(files['framework.txt']?.trim()).toBe('a');
  expect(files['implementer.txt']?.trim()).toBe('implementer');
});

test('a user who resumes after the base changed with committed QA work and uncommitted implementer edits keeps both edits once and discards the resumed setup output', async (t) => {
  const { repo, other } = await initClones();
  const first = await harness(t, {
    root: repo.root,
    issue: ISSUE,
    config: CONFIG,
    qaText: 'Added a failing test.\ncommit: test: cover the flag\nsummary: add a test',
    stopNowDuring: 'implementer',
  });
  useRealGit(first);
  let checks = 0;
  first.context.ports.runCheck = async (command) => {
    checks += 1;
    return {
      code: checks === 1 ? 1 : 0,
      output: checks === 1 ? `${command} failed` : 'ok',
      timedOut: false,
    };
  };
  expect((await first.run()).outcome).toBe('stopped');

  await pushBase(other, { 'framework.txt': 'a\n' });
  const resumed = await harness(t, {
    root: repo.root,
    saved: (await first.state())!,
    issue: ISSUE,
    config: {
      commands: { ...CONFIG.commands, setup: 'echo setup > setup.txt' },
    },
  });
  useRealGit(resumed);
  resumed.context.ports.runCheck = async () => ({ code: 0, output: 'ok', timedOut: false });
  const agent = resumed.context.ports.runAgent;
  let seenBase: string | undefined;
  resumed.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      seenBase = await readFile(join(request.cwd, 'framework.txt'), 'utf8').catch(() => undefined);
    }
    return agent(recorder, request);
  };

  const report = await resumed.run();
  expect(report.outcome, report.reason).toBe('done');
  expect(seenBase).toBe('a\n');
  const prompt = resumed.prompts.find((entry) => entry.role === 'implementer')!.prompt;
  expect(prompt).toContain('framework.txt');
  expectRefreshGuidance(prompt);
  const files = await landedFiles(other);
  expect(files['framework.txt']?.trim()).toBe('a');
  expect(files['qa.txt']?.trim()).toBe('qa');
  expect(files['implementer.txt']?.trim()).toBe('implementer');
  expect(files['setup.txt']).toBe(undefined);
});

test('a user who resumes on a base that switched test frameworks sees the implementer told to revalidate the reproduction against the current framework', async (t) => {
  const { repo, other } = await initClones();
  await pushBase(other, { 'runner.txt': 'node:test\n' });
  const first = await harness(t, { root: repo.root, config: CONFIG, stopNowDuring: 'implementer' });
  useRealGit(first);
  expect((await first.run()).outcome).toBe('stopped');

  await pushBase(other, { 'runner.txt': 'vitest\n' });
  const resumed = await harness(t, {
    root: repo.root,
    saved: (await first.state())!,
    issue: ISSUE,
    config: CONFIG,
  });
  useRealGit(resumed);
  const agent = resumed.context.ports.runAgent;
  let seenRunner: string | undefined;
  resumed.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      seenRunner = await readFile(join(request.cwd, 'runner.txt'), 'utf8');
    }
    return agent(recorder, request);
  };

  const report = await resumed.run();
  expect(report.outcome, report.reason).toBe('done');
  expect(seenRunner).toBe('vitest\n');
  const prompt = resumed.prompts.find((entry) => entry.role === 'implementer')!.prompt;
  expect(prompt).toContain('vitest');
  expectRefreshGuidance(prompt);
  const files = await landedFiles(other);
  expect(files['runner.txt']?.trim()).toBe('vitest');
});

test('a user who resumes on a changed base with a conflicting change gets the conflict resolved before the reviewer sees the tree', async (t) => {
  const { repo, other } = await initClones();
  const first = await harness(t, {
    root: repo.root,
    config: CONFIG,
    stopNowDuring: 'reviewer',
  });
  useRealGit(first);
  const firstAgent = first.context.ports.runAgent;
  first.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      await writeFile(join(request.cwd, 'a.txt'), 'issue\n');
    }
    return firstAgent(recorder, request);
  };
  expect((await first.run()).outcome).toBe('stopped');

  await pushBase(other, { 'a.txt': 'base\n' });
  const resumed = await harness(t, {
    root: repo.root,
    saved: (await first.state())!,
    issue: ISSUE,
    config: CONFIG,
  });
  useGit(resumed, async (worktree) => {
    await writeFile(join(worktree, 'a.txt'), 'resolved\n');
  });
  Object.assign(resumed.context.ports, {
    runSetup: PORTS.runSetup,
    runCheck: PORTS.runCheck,
    runFormat: PORTS.runFormat,
    pushBranch: PORTS.pushBranch,
    fastForwardBase: PORTS.fastForwardBase,
    deleteBranch: PORTS.deleteBranch,
    deleteRemoteBranch: PORTS.deleteRemoteBranch,
  });
  const agent = resumed.context.ports.runAgent;
  let seenConflict: string | undefined;
  resumed.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'reviewer') {
      seenConflict = await readFile(join(request.cwd, 'a.txt'), 'utf8');
    }
    return agent(recorder, request);
  };

  const report = await resumed.run();
  expect(report.outcome, report.reason).toBe('done');
  expect(seenConflict).toBe('resolved\n');
  expect(roles(resumed).indexOf('fixer')).toBeLessThan(roles(resumed).indexOf('reviewer'));
  const files = await landedFiles(other);
  expect(files['a.txt']?.trim()).toBe('resolved');
  expect(files['implementer.txt']?.trim()).toBe('implementer');
});

test('a user who resumes on a changed base whose conflict the fixer leaves unresolved gets the issue handed over without a review or landing', async (t) => {
  const { repo, other } = await initClones();
  const first = await harness(t, {
    root: repo.root,
    config: CONFIG,
    stopNowDuring: 'reviewer',
  });
  useRealGit(first);
  const firstAgent = first.context.ports.runAgent;
  first.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      await writeFile(join(request.cwd, 'a.txt'), 'issue\n');
    }
    return firstAgent(recorder, request);
  };
  expect((await first.run()).outcome).toBe('stopped');

  await pushBase(other, { 'a.txt': 'base\n' });
  const base = await remoteMain(other);
  const resumed = await harness(t, {
    root: repo.root,
    saved: (await first.state())!,
    issue: ISSUE,
    config: CONFIG,
  });
  useRealGit(resumed);

  const report = await resumed.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('merge conflict');
  expect(roles(resumed)).toContain('fixer');
  expect(roles(resumed)).not.toContain('reviewer');
  expect(await remoteMain(other)).toBe(base);
});

test('a user who resumes an issue on an unchanged base gets no change briefing or redundant integration before the implementer runs', async (t) => {
  const { repo, other } = await initClones();
  const first = await harness(t, { root: repo.root, config: CONFIG, stopNowDuring: 'implementer' });
  useRealGit(first);
  expect((await first.run()).outcome).toBe('stopped');

  const resumed = await harness(t, {
    root: repo.root,
    saved: (await first.state())!,
    issue: ISSUE,
    config: CONFIG,
  });
  useRealGit(resumed);
  const sequence: string[] = [];
  const startMerge = resumed.context.ports.startMerge;
  resumed.context.ports.startMerge = async (...args) => {
    sequence.push('merge');
    return startMerge(...args);
  };
  const agent = resumed.context.ports.runAgent;
  resumed.context.ports.runAgent = async (recorder, request) => {
    sequence.push(request.name);
    return agent(recorder, request);
  };

  const report = await resumed.run();
  expect(report.outcome, report.reason).toBe('done');
  expect(sequence[0]).toBe('implementer');
  const prompt = resumed.prompts.find((entry) => entry.role === 'implementer')!.prompt;
  expect(prompt).not.toMatch(/revalidat|changes since|since your checkpoint/i);
  const files = await landedFiles(other);
  expect(files['implementer.txt']?.trim()).toBe('implementer');
});

test('a user whose base changes while an implementer is working gets the change landed without the active agent being interrupted', async (t) => {
  const { repo, other } = await initClones();
  const target = await harness(t, { root: repo.root, config: CONFIG });
  useRealGit(target);
  const agent = target.context.ports.runAgent;
  let pushed = false;
  let implementerCalls = 0;
  target.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      implementerCalls += 1;
      if (!pushed) {
        pushed = true;
        await pushBase(other, { 'framework.txt': 'a\n' });
      }
    }
    return agent(recorder, request);
  };

  const report = await target.run();
  expect(report.outcome, report.reason).toBe('done');
  expect(implementerCalls).toBe(1);
  expect(roles(target).filter((role) => role === 'implementer')).toHaveLength(1);
  expect(roles(target)).toContain('reviewer');
  const files = await landedFiles(other);
  expect(files['framework.txt']?.trim()).toBe('a');
  expect(files['implementer.txt']?.trim()).toBe('implementer');
});

test('a user who hunts again after a worker restart and a base change sees the hunter get the intervening change as context', async (t) => {
  const { repo, other } = await initClones();
  const target = await harness(t, { root: repo.root });
  target.context.ports.huntWorktree = (_repo, base, remote) => huntWorktree(repo, base, remote);
  expect(await hunter(target.context).hunt(1)).toBe(false);

  await pushBase(other, { 'hunted-change.txt': 'new\n' });
  expect(await hunter(target.context).hunt(1)).toBe(false);
  expect(roles(target)).toStrictEqual(['hunter', 'hunter']);
  const prompt = target.prompts[1]!.prompt;
  expect(prompt).toContain('hunted-change.txt');
  expectRefreshGuidance(prompt);
});

test('a user whose refreshed base conflicts with uncommitted implementer edits still has those edits pushed to the remote', async (t) => {
  const { repo, other } = await initClones();
  const first = await harness(t, { root: repo.root, config: CONFIG });
  useRealGit(first);
  const firstAgent = first.context.ports.runAgent;
  first.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      await writeFile(join(request.cwd, 'kept.txt'), 'kept\n');
      first.stopNow();
      throw new Error('The run stopped.');
    }
    return firstAgent(recorder, request);
  };
  expect((await first.run()).outcome).toBe('stopped');

  await pushBase(other, { 'kept.txt': 'base\n' });
  const resumed = await harness(t, {
    root: repo.root,
    saved: (await first.state())!,
    issue: ISSUE,
    config: CONFIG,
  });
  useRealGit(resumed);

  const report = await resumed.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('merge conflict');
  const branch = (await git(other, 'ls-remote', '--heads', 'origin', '7')).trim();
  expect(branch).not.toBe('');
  await git(other, 'fetch', '-q', 'origin', '7');
  expect((await git(other, 'show', 'FETCH_HEAD:kept.txt')).trim()).toBe('kept');
});

test('a user who resumes after a base change with committed QA work and uncommitted implementer edits gets the implementer edits landed under the implementer subject when the implementer writes no more', async (t) => {
  const { repo, other } = await initClones();
  const first = await harness(t, {
    root: repo.root,
    config: CONFIG,
    qaText: 'Added a failing test.\ncommit: test: cover the flag\nsummary: add a test',
  });
  useRealGit(first);
  first.context.ports.runCheck = async (command) => ({
    code: 1,
    output: `${command} failed`,
    timedOut: false,
  });
  const firstAgent = first.context.ports.runAgent;
  first.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      await writeFile(join(request.cwd, 'kept.txt'), 'kept\n');
      first.stopNow();
      throw new Error('The run stopped.');
    }
    return firstAgent(recorder, request);
  };
  expect((await first.run()).outcome).toBe('stopped');

  await pushBase(other, { 'framework.txt': 'a\n' });
  const resumed = await harness(t, {
    root: repo.root,
    saved: (await first.state())!,
    issue: ISSUE,
    config: CONFIG,
  });
  useRealGit(resumed);
  resumed.context.ports.runCheck = async () => ({ code: 0, output: 'ok', timedOut: false });
  const resumedAgent = resumed.context.ports.runAgent;
  resumed.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      return result('No further change.');
    }
    return resumedAgent(recorder, request);
  };

  const report = await resumed.run();
  expect(report.outcome, report.reason).toBe('done');
  const landed = await remoteMain(other);
  expect(await git(other, 'log', '-1', '--format=%s', landed)).toBe('fix: Add a flag (#7)');
  const files = await landedFiles(other);
  expect(files['framework.txt']?.trim()).toBe('a');
  expect(files['qa.txt']?.trim()).toBe('qa');
  expect(files['kept.txt']?.trim()).toBe('kept');
});

test('a user who resumes after a base change with only committed QA work and no implementer change is handed over without landing the base merge', async (t) => {
  const { repo, other } = await initClones();
  const first = await harness(t, {
    root: repo.root,
    config: CONFIG,
    qaText: 'Added a failing test.\ncommit: test: cover the flag\nsummary: add a test',
  });
  useRealGit(first);
  first.context.ports.runCheck = async (command) => ({
    code: 1,
    output: `${command} failed`,
    timedOut: false,
  });
  const firstAgent = first.context.ports.runAgent;
  first.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      first.stopNow();
      throw new Error('The run stopped.');
    }
    return firstAgent(recorder, request);
  };
  expect((await first.run()).outcome).toBe('stopped');

  await pushBase(other, { 'framework.txt': 'a\n' });
  const base = await remoteMain(other);
  const resumed = await harness(t, {
    root: repo.root,
    saved: (await first.state())!,
    issue: ISSUE,
    config: CONFIG,
  });
  useRealGit(resumed);
  resumed.context.ports.runCheck = async () => ({ code: 0, output: 'ok', timedOut: false });
  const resumedAgent = resumed.context.ports.runAgent;
  resumed.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      return result('No further change.');
    }
    return resumedAgent(recorder, request);
  };

  const report = await resumed.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('no implementation commit');
  expect(await remoteMain(other)).toBe(base);
});

test('a user who resumes a stopped issue after a person pushes a commit following a base refresh keeps the person commit and lands it with the issue', async (t) => {
  const { repo, other } = await initClones();
  const first = await harness(t, { root: repo.root, config: CONFIG, stopNowDuring: 'implementer' });
  useRealGit(first);
  expect((await first.run()).outcome).toBe('stopped');

  await pushBase(other, { 'framework.txt': 'a\n' });
  const refreshed = await harness(t, {
    root: repo.root,
    saved: (await first.state())!,
    issue: ISSUE,
    config: CONFIG,
    stopNowDuring: 'implementer',
  });
  useRealGit(refreshed);
  expect((await refreshed.run()).outcome).toBe('stopped');

  await git(other, 'fetch', '-q', 'origin');
  await git(other, 'checkout', '-q', '-B', '7', 'origin/7');
  await commit(other, 'person.txt');
  await git(other, 'push', '-q', 'origin', '7');

  const resumed = await harness(t, {
    root: repo.root,
    saved: (await refreshed.state())!,
    issue: ISSUE,
    config: CONFIG,
  });
  useRealGit(resumed);
  const report = await resumed.run();
  expect(report.outcome, report.reason).toBe('done');
  const files = await landedFiles(other);
  expect(files['framework.txt']?.trim()).toBe('a');
  expect(files['person.txt']?.trim()).toBe('person.txt');
  expect(files['implementer.txt']?.trim()).toBe('implementer');
});

test('a user who resumes after a refreshed issue was handed over for a changed HEAD keeps the implementer commit', async (t) => {
  const { repo, other } = await initClones();
  const first = await harness(t, { root: repo.root, config: CONFIG, stopNowDuring: 'implementer' });
  useRealGit(first);
  expect((await first.run()).outcome).toBe('stopped');

  await pushBase(other, { 'framework.txt': 'a\n' });
  const handed = await harness(t, {
    root: repo.root,
    saved: (await first.state())!,
    issue: ISSUE,
    config: CONFIG,
  });
  useRealGit(handed);
  const agent = handed.context.ports.runAgent;
  handed.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      await writeFile(join(request.cwd, 'agent.txt'), 'agent\n');
      await git(request.cwd, 'add', 'agent.txt');
      await git(request.cwd, 'commit', '-q', '-m', 'agent commit');
      return result('commit: fix: work on issue');
    }
    return agent(recorder, request);
  };
  expect((await handed.run()).reason).toBe('agent changed HEAD');

  const resumed = await harness(t, {
    root: repo.root,
    saved: (await handed.state())!,
    issue: ISSUE,
    config: CONFIG,
  });
  useRealGit(resumed);
  const report = await resumed.run();
  expect(report.outcome, report.reason).toBe('done');
  const files = await landedFiles(other);
  expect(files['framework.txt']?.trim()).toBe('a');
  expect(files['agent.txt']?.trim()).toBe('agent');
  expect(files['implementer.txt']?.trim()).toBe('implementer');
});

test('a user who resumes an issue in review on a changed base whose conflict the fixer resolves lands under the implementer subject', async (t) => {
  const { repo, other } = await initClones();
  const first = await harness(t, {
    root: repo.root,
    config: CONFIG,
    stopNowDuring: 'reviewer',
    implementerText: ['Done.\ncommit: feat: add the flag'],
  });
  useRealGit(first);
  const firstAgent = first.context.ports.runAgent;
  first.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      await writeFile(join(request.cwd, 'a.txt'), 'issue\n');
    }
    return firstAgent(recorder, request);
  };
  expect((await first.run()).outcome).toBe('stopped');

  await pushBase(other, { 'a.txt': 'base\n' });
  const resumed = await harness(t, {
    root: repo.root,
    saved: (await first.state())!,
    issue: ISSUE,
    config: CONFIG,
    fixerText: 'Resolved the conflict.',
  });
  useGit(resumed, async (worktree) => {
    await writeFile(join(worktree, 'a.txt'), 'resolved\n');
  });
  Object.assign(resumed.context.ports, {
    runSetup: PORTS.runSetup,
    runCheck: PORTS.runCheck,
    runFormat: PORTS.runFormat,
    pushBranch: PORTS.pushBranch,
    fastForwardBase: PORTS.fastForwardBase,
    deleteBranch: PORTS.deleteBranch,
    deleteRemoteBranch: PORTS.deleteRemoteBranch,
  });

  const report = await resumed.run();
  expect(report.outcome, report.reason).toBe('done');
  const landed = await remoteMain(other);
  expect(await git(other, 'log', '-1', '--format=%s', landed)).toBe('feat: add the flag (#7)');
  const files = await landedFiles(other);
  expect(files['a.txt']?.trim()).toBe('resolved');
  expect(files['implementer.txt']?.trim()).toBe('implementer');
});

async function stoppedDuringLandedChecks(t: TestContext): Promise<{
  root: string;
  other: string;
  saved: Awaited<ReturnType<Harness['state']>>;
  landed: string;
}> {
  const { repo, other } = await initClones();
  const first = await harness(t, { root: repo.root, config: CONFIG });
  useRealGit(first);
  let landed = '';
  first.context.ports.waitForCiChecks = async (_repo, sha) => {
    landed = sha;
    first.stopNow();
    throw new Error('The run stopped.');
  };
  expect((await first.run()).outcome).toBe('stopped');
  expect(await remoteMain(other)).toBe(landed);
  return { root: repo.root, other, saved: (await first.state())!, landed };
}

test('a user who resumes a run that stopped during the checks of a landed commit after the base moved gets the checks of the landed commit awaited and the issue closed as done', async (t) => {
  const { root, other, saved, landed } = await stoppedDuringLandedChecks(t);
  await pushBase(other, { 'framework.txt': 'a\n' });
  const resumed = await harness(t, {
    root,
    saved,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    config: CONFIG,
  });
  useRealGit(resumed);

  const report = await resumed.run();
  expect(report.outcome, report.reason).toBe('done');
  expect(report.reason).toBe(undefined);
  expect(resumed.baseWaits).toStrictEqual([landed]);
  expect(resumed.closed).toStrictEqual([7]);
  expect(resumed.comments.join('\n')).not.toMatch(/empty change/);
  const main = await remoteMain(other);
  expect(await git(other, 'log', '--format=%s', `${landed}..${main}`)).not.toMatch(/^revert/i);
  const files = await landedFiles(other);
  expect(files['framework.txt']?.trim()).toBe('a');
  expect(files['implementer.txt']?.trim()).toBe('implementer');
});

test('a user who resumes a run that stopped during the checks of a landed commit after the base moved and whose checks fail gets the fixer to fix them and the issue closed as done', async (t) => {
  const { root, other, saved, landed } = await stoppedDuringLandedChecks(t);
  await pushBase(other, { 'framework.txt': 'a\n' });
  const resumed = await harness(t, {
    root,
    saved,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    config: CONFIG,
    baseChecks: ['fail', 'pass'],
  });
  useRealGit(resumed);
  const agent = resumed.context.ports.runAgent;
  resumed.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'fixer') {
      await writeFile(join(request.cwd, 'fixer.txt'), 'fixed\n');
    }
    return agent(recorder, request);
  };

  const report = await resumed.run();
  expect(report.outcome, report.reason).toBe('done');
  expect(resumed.baseWaits[0]).toBe(landed);
  expect(resumed.baseWaits.length).toBeGreaterThanOrEqual(2);
  expect(roles(resumed)).toContain('fixer');
  expect(resumed.closed).toStrictEqual([7]);
  const main = await remoteMain(other);
  expect(await git(other, 'log', '--format=%s', `${landed}..${main}`)).not.toMatch(/^revert/i);
  const files = await landedFiles(other);
  expect(files['framework.txt']?.trim()).toBe('a');
  expect(files['implementer.txt']?.trim()).toBe('implementer');
  expect(files['fixer.txt']?.trim()).toBe('fixed');
});

test('a user who resumes after the base moved with a committed unlanded fix on top of the landed commit gets that fix landed first', async (t) => {
  const { root, other, saved, landed } = await stoppedDuringLandedChecks(t);
  const worktree = join(root, '.worktrees', 'next-issue-7');
  await writeFile(join(worktree, 'fixer.txt'), 'fixed\n');
  await git(worktree, 'add', 'fixer.txt');
  await git(worktree, 'commit', '-q', '-m', 'fix: address the checks');
  await pushBase(other, { 'framework.txt': 'a\n' });
  const resumed = await harness(t, {
    root,
    saved,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    config: CONFIG,
  });
  useRealGit(resumed);

  const report = await resumed.run();
  expect(report.outcome, report.reason).toBe('done');
  expect(resumed.closed).toStrictEqual([7]);
  const main = await remoteMain(other);
  expect(resumed.baseWaits.at(-1)).toBe(main);
  expect(await git(other, 'log', '--format=%s', `${landed}..${main}`)).not.toMatch(/^revert/i);
  const files = await landedFiles(other);
  expect(files['framework.txt']?.trim()).toBe('a');
  expect(files['implementer.txt']?.trim()).toBe('implementer');
  expect(files['fixer.txt']?.trim()).toBe('fixed');
});

test('a user who resumes a handed-over issue with no new commit from a person after the base moved gets the checks of the landed commit awaited and the issue closed as done', async (t) => {
  const { repo, other } = await initClones();
  const first = await harness(t, { root: repo.root, config: CONFIG });
  useRealGit(first);
  let landed = '';
  first.context.ports.waitForCiChecks = async (_repo, sha) => {
    landed = sha;
    return 'timeout';
  };
  const firstReport = await first.run();
  expect(firstReport.outcome, firstReport.reason).toBe('needs-human');
  expect(firstReport.reason).toBe('main checks timeout');
  const saved = (await first.state())!;
  expect(saved.handedOver).toBe(true);
  expect(saved.landed).toStrictEqual([landed]);

  await pushBase(other, { 'framework.txt': 'a\n' });
  const resumed = await harness(t, { root: repo.root, saved, issue: ISSUE, config: CONFIG });
  useRealGit(resumed);

  const report = await resumed.run();
  expect(report.outcome, report.reason).toBe('done');
  expect(report.reason).not.toBe('empty change');
  expect(resumed.baseWaits).toStrictEqual([landed]);
  expect(resumed.closed).toStrictEqual([7]);
  const main = await remoteMain(other);
  expect(await git(other, 'log', '--format=%s', `${landed}..${main}`)).not.toMatch(/^revert/i);
  const files = await landedFiles(other);
  expect(files['framework.txt']?.trim()).toBe('a');
  expect(files['implementer.txt']?.trim()).toBe('implementer');
});

test('a user who resumes an issue with a moved base where the fixer commits during the merge gets a hand-over with the agent-changed-HEAD reason, the needs-human label and the worktree kept', async (t) => {
  const { repo, other } = await initClones();
  const first = await harness(t, {
    root: repo.root,
    config: CONFIG,
    stopNowDuring: 'reviewer',
  });
  useRealGit(first);
  const firstAgent = first.context.ports.runAgent;
  first.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      await writeFile(join(request.cwd, 'a.txt'), 'issue\n');
    }
    return firstAgent(recorder, request);
  };
  expect((await first.run()).outcome).toBe('stopped');

  await pushBase(other, { 'a.txt': 'base\n' });
  const base = await remoteMain(other);
  const resumed = await harness(t, {
    root: repo.root,
    saved: (await first.state())!,
    issue: ISSUE,
    config: CONFIG,
  });
  useRealGit(resumed);
  const agent = resumed.context.ports.runAgent;
  resumed.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'fixer') {
      await writeFile(join(request.cwd, 'a.txt'), 'resolved\n');
      await git(request.cwd, 'add', 'a.txt');
      await git(request.cwd, 'commit', '-q', '-m', 'merge');
    }
    return agent(recorder, request);
  };

  const worktree = join(repo.root, '.worktrees', 'next-issue-7');
  const report = await resumed.run();

  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('agent changed HEAD');
  expect(resumed.labels.some(({ label }) => label === 'status:needs-human')).toBe(true);
  expect(existsSync(worktree)).toBe(true);
  expect(await remoteMain(other)).toBe(base);
});

test('a user who resumes an issue with a landed commit and a moved base where the fixer commits during the merge keeps the halt and gets a hand-over with the agent-changed-HEAD reason and the unverified-base note', async (t) => {
  const { root, other, saved } = await stoppedDuringLandedChecks(t);
  const worktree = join(root, '.worktrees', 'next-issue-7');
  await writeFile(join(worktree, 'fixer.txt'), 'branch\n');
  await git(worktree, 'add', 'fixer.txt');
  await git(worktree, 'commit', '-q', '-m', 'fix: branch work');
  await pushBase(other, { 'fixer.txt': 'base\n' });
  const base = await remoteMain(other);
  const resumed = await harness(t, {
    root,
    saved,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    config: CONFIG,
  });
  useRealGit(resumed);
  const agent = resumed.context.ports.runAgent;
  resumed.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'fixer') {
      await writeFile(join(request.cwd, 'fixer.txt'), 'resolved\n');
      await git(request.cwd, 'add', 'fixer.txt');
      await git(request.cwd, 'commit', '-q', '-m', 'merge');
    }
    return agent(recorder, request);
  };

  const report = await resumed.run();

  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('agent changed HEAD');
  expect(report.halt).toBe(true);
  expect(resumed.context.halted).toBe(true);
  expect((await resumed.state())?.halted).toBe(true);
  expect(resumed.labels.some(({ label }) => label === 'status:needs-human')).toBe(true);
  expect(existsSync(worktree)).toBe(true);
  expect(await remoteMain(other)).toBe(base);
  const comment = resumed.comments.at(-1) ?? '';
  expect(comment).toMatch(/changed HEAD/);
  expect(comment).toMatch(/landed commit is on `main`/);
  expect(comment).toMatch(/checks were not awaited/);
});
