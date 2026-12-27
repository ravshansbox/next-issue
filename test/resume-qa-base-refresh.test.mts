import { expect, test, type TestContext } from 'vitest';
import { branchName } from '../src/shared/git.mts';
import { NO_FAILING_TEST_LABEL } from '../src/shared/labels.mts';
import { AccountError } from '../src/worker/agents.mts';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { type Harness, harness, ISSUE, result, roles } from './harness.mts';
import { landedFiles, pushBase, remoteMain, useGit, writeFiles } from './real-git.mts';

const CONFIG = {
  commands: {
    setup: 'true',
    format: 'true',
    typecheck: 'true',
    lint: 'true',
    testChanged: 'test ! -f qa.txt || test -f implementer.txt',
  },
};

const QA_TEXT = 'The test for the flag fails as expected.\ncommit: test: cover the flag';

const BASE_CHANGE = { 'framework.txt': 'a\n' };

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

function usageLimit(): AccountError {
  return new AccountError('qa', 'rate_limit', 'You have hit your limit');
}

async function initClones(): Promise<{ repo: Harness['context']['repo']; other: string }> {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  return { repo, other };
}

async function resumedHarness(t: TestContext, root: string, qaText: string): Promise<Harness> {
  const resumed = await harness(t, { root, issue: ISSUE, config: CONFIG, qaText });
  useRealGit(resumed);
  return resumed;
}

async function resumeAfterUsageLimit(t: TestContext, baseChange: Record<string, string>) {
  const { repo, other } = await initClones();
  const limited = await harness(t, {
    root: repo.root,
    config: CONFIG,
    agentFailures: [usageLimit()],
  });
  useRealGit(limited);
  await expect(limited.run()).rejects.toThrow('rate_limit');

  if (Object.keys(baseChange).length > 0) {
    await pushBase(other, baseChange);
  }
  return { resumed: await resumedHarness(t, repo.root, QA_TEXT), other };
}

for (const { situation, baseChange } of [
  { situation: 'on an unchanged base', baseChange: {} },
  { situation: 'after a push to the base', baseChange: BASE_CHANGE },
]) {
  test(`a user whose QA agent hits a usage limit after it wrote the tests sees the resumed issue land those tests ${situation}`, async (t) => {
    const { resumed, other } = await resumeAfterUsageLimit(t, baseChange);

    const report = await resumed.run();

    expect(report.outcome, report.reason).toBe('done');
    expect(roles(resumed)).toStrictEqual(['qa', 'implementer', 'reviewer']);
    expect(await landedFiles(other)).toMatchObject({ 'qa.txt': 'qa' });
  });
}

test('a user who resumes an interrupted QA agent after a push to the base sees it get its tests as uncommitted edits on the new base', async (t) => {
  const { resumed, other } = await resumeAfterUsageLimit(t, BASE_CHANGE);
  const base = await remoteMain(other);
  const agent = resumed.context.ports.runAgent;
  let seen: { edits: string; hasNewBase: boolean } | undefined;
  resumed.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'qa') {
      seen = {
        edits: await git(request.cwd, 'status', '--porcelain'),
        hasNewBase: (await git(request.cwd, 'merge-base', 'HEAD', base)) === base,
      };
    }
    return agent(recorder, request);
  };

  await resumed.run();

  expect(seen).toStrictEqual({ edits: '?? qa.txt', hasNewBase: true });
});

test('a user whose interrupted QA agent wrote no tests and gives no reason after a push to the base gets the issue handed over', async (t) => {
  const { repo, other } = await initClones();
  const limited = await harness(t, { root: repo.root, config: CONFIG });
  useRealGit(limited);
  limited.context.ports.runAgent = async () => {
    throw usageLimit();
  };
  await expect(limited.run()).rejects.toThrow('rate_limit');

  await pushBase(other, BASE_CHANGE);
  const base = await remoteMain(other);
  const resumed = await resumedHarness(t, repo.root, QA_TEXT);
  resumed.context.ports.runAgent = async () => result(QA_TEXT);

  const report = await resumed.run();

  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('no QA commit');
  expect(await remoteMain(other)).toBe(base);
});

test('a user whose setup fails after a push to the base and removes the label sees the resumed issue land the tests of the interrupted QA agent', async (t) => {
  const { repo, other } = await initClones();
  const limited = await harness(t, {
    root: repo.root,
    config: CONFIG,
    agentFailures: [usageLimit()],
  });
  useRealGit(limited);
  await expect(limited.run()).rejects.toThrow('rate_limit');
  await pushBase(other, BASE_CHANGE);
  const failing = await resumedHarness(t, repo.root, QA_TEXT);
  let setups = 0;
  failing.context.ports.runSetup = async () => ({ code: ++setups === 1 ? 0 : 1, stderr: '' });
  expect((await failing.run()).reason).toBe('setup failed');

  const retried = await resumedHarness(t, repo.root, QA_TEXT);
  const report = await retried.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(await landedFiles(other)).toMatchObject({ 'qa.txt': 'qa' });
});

for (const { commit, file, resolution, tests } of [
  { commit: 'a commit', file: 'person.txt', resolution: {}, tests: 'qa' },
  {
    commit: 'a commit that conflicts with the base',
    file: 'framework.txt',
    resolution: {},
    tests: 'qa',
  },
  {
    commit: 'a commit whose conflict with the base is resolved by also changing the tests',
    file: 'framework.txt',
    resolution: { 'qa.txt': 'resolved\n' },
    tests: 'resolved',
  },
]) {
  test(`a user who pushes ${commit} to the issue branch while the QA agent is interrupted sees the QA agent get its tests as uncommitted edits on top of that commit after a push to the base`, async (t) => {
    const { resumed, other } = await resumeAfterUsageLimit(t, BASE_CHANGE);
    const branch = branchName(ISSUE.number);
    await git(other, 'checkout', '-q', '-b', branch, 'HEAD~1');
    await writeFiles(other, { [file]: 'mine\n' });
    await git(other, 'add', '-A');
    await git(other, 'commit', '-q', '-m', 'person');
    await git(other, 'push', '-q', 'origin', branch);
    const pushed = await git(other, 'rev-parse', 'HEAD');

    const agent = resumed.context.ports.runAgent;
    let kept: boolean | undefined;
    let edits: string | undefined;
    resumed.context.ports.runAgent = async (recorder, request) => {
      if (request.name === 'fixer') {
        await writeFiles(request.cwd, { [file]: 'mine\n', ...resolution });
        return result('commit: chore: resolve the conflict');
      }
      if (request.name === 'qa') {
        edits = await git(request.cwd, 'status', '--porcelain');
        const [head] = (await git(other, 'ls-remote', 'origin', `refs/heads/${branch}`)).split(
          '\t',
        );
        await git(other, 'fetch', '-q', 'origin');
        kept = (await git(other, 'merge-base', pushed, head!)) === pushed;
        return result(QA_TEXT);
      }
      return agent(recorder, request);
    };

    const report = await resumed.run();

    expect(edits).toBe('?? qa.txt');
    expect(kept).toBe(true);
    expect(report.outcome, report.reason).toBe('done');
    expect(await landedFiles(other)).toMatchObject({ [file]: 'mine', 'qa.txt': tests });
  });
}

test('a user whose base change and conflict resolution both edit the test file sees the pushed issue branch keep the base change', async (t) => {
  const { resumed, other } = await resumeAfterUsageLimit(t, {
    'framework.txt': 'a\n',
    'qa.txt': 'base\n',
  });
  const branch = branchName(ISSUE.number);
  await git(other, 'checkout', '-q', '-b', branch, 'HEAD~1');
  await writeFiles(other, { 'framework.txt': 'mine\n' });
  await git(other, 'add', '-A');
  await git(other, 'commit', '-q', '-m', 'person');
  await git(other, 'push', '-q', 'origin', branch);

  const agent = resumed.context.ports.runAgent;
  let pushed: string | undefined;
  resumed.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'fixer') {
      await writeFiles(request.cwd, { 'framework.txt': 'mine\n', 'qa.txt': 'base\nqa\n' });
      return result('commit: chore: resolve the conflict');
    }
    if (request.name === 'qa') {
      await git(other, 'fetch', '-q', 'origin');
      pushed = await git(other, 'show', `origin/${branch}:qa.txt`);
      return result(QA_TEXT);
    }
    return agent(recorder, request);
  };

  await resumed.run();

  expect(pushed).toBe('base\nqa');
});

test('a user whose implementer of a no-failing-test issue is interrupted before a push to the base sees it get its edits committed', async (t) => {
  const { repo, other } = await initClones();
  const issue = { ...ISSUE, labels: [...ISSUE.labels, NO_FAILING_TEST_LABEL] };
  const limited = await harness(t, {
    root: repo.root,
    issue,
    config: CONFIG,
    agentFailures: [usageLimit()],
  });
  useRealGit(limited);
  await expect(limited.run()).rejects.toThrow('rate_limit');
  await pushBase(other, BASE_CHANGE);
  const resumed = await harness(t, { root: repo.root, issue, config: CONFIG });
  useRealGit(resumed);
  const agent = resumed.context.ports.runAgent;
  let seen: string | undefined;
  resumed.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      seen = await git(request.cwd, 'status', '--porcelain');
    }
    return agent(recorder, request);
  };

  await resumed.run();

  expect(seen).toBe('');
});
