import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { chmod, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test, type TestContext } from 'vitest';
import { AccountError, type AgentRequest, runAgent as runClaude } from '../src/worker/agents.mts';
import { commitAll } from '../src/shared/git-commit.mts';
import { NO_FAILING_TEST_LABEL } from '../src/shared/labels.mts';
import { pushToBase, squashOnto } from '../src/worker/git-land.mts';
import {
  diff,
  diffFiles,
  discardChanges,
  holdNestedCheckouts,
  isDirty,
  latestSubject,
  restoreEdits,
  revision,
  saveEdits,
  setAside,
  worktreeTree,
} from '../src/shared/git.mts';
import type { Recorder } from '../src/worker/observe.mts';
import { addWorktree, findWorktree, removeWorktree } from '../src/shared/worktree.mts';
import { clones, git } from './clones.mts';
import { APPROVE, changes, type Harness, harness, ISSUE, type Plan, roles } from './harness.mts';
import { tempDir } from './temp-dir.mts';

const REQUEST_TIMEOUT = 'Request timed out.';

const CONNECT_TIMEOUT = 'fetch failed: Connect Timeout Error';

const INTERRUPTED =
  'Streaming response failed: [upstream_interrupted] upstream stream interrupted before completion';

const INTERRUPTED_STREAMS = [
  'stream disconnected before completion: stream closed before response.completed',
  'terminated: other side closed (UND_ERR_SOCKET)',
  'Anthropic stream ended before message_stop',
  'API Error: Connection to the API was lost (ECONNRESET). This is usually temporary — try again.',
];

const HAND_OVER = '### next-issue · Hand-over: needs help';

const TIMEOUT = { timeout: 30_000 };

async function brokenClaude(t: TestContext, error: string) {
  const folder = await tempDir();
  t.onTestFinished(() => rm(folder, { recursive: true, force: true }));
  const reply = JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: true,
    result: error,
    modelUsage: {},
  });
  const command = join(folder, 'claude');
  await writeFile(command, `#!/bin/sh\ncat > /dev/null\nprintf '%s\\n' '${reply}'\n`);
  await chmod(command, 0o755);
  return (recorder: Recorder, request: AgentRequest) =>
    runClaude(recorder, {
      ...request,
      cli: 'claude',
      model: undefined,
      cwd: folder,
      runtime: { env: { PATH: `${folder}${delimiter}${process.env.PATH}` } },
    });
}

async function addSocketAndPipe(t: TestContext, folder: string): Promise<void> {
  const short = await tempDir();
  const server = createServer().listen(join(short, 'socket'));
  t.onTestFinished(async () => {
    server.close();
    await rm(short, { recursive: true, force: true });
  });
  await once(server, 'listening');
  await rename(join(short, 'socket'), join(folder, 'daemon.ipc'));
  await promisify(execFile)('mkfifo', [join(folder, 'pipe')]);
}

type Failing = {
  role: string;
  errors: string[];
  during?: (request: AgentRequest) => Promise<unknown>;
};

async function failNetwork(t: TestContext, target: Harness, failing: Failing): Promise<void> {
  const { role, errors, during } = failing;
  const failures = await Promise.all(errors.map((error) => brokenClaude(t, error)));
  const { ports } = target.context;
  const fakeAgent = ports.runAgent;
  ports.runAgent = async (recorder, request) => {
    const failure = request.name === role ? failures.shift() : undefined;
    if (failure === undefined) {
      return fakeAgent(recorder, request);
    }
    await during?.(request);
    target.prompts.push({ role, prompt: request.prompt });
    return failure(recorder, request);
  };
}

function calls(target: Harness, role: string): number {
  return roles(target).filter((name) => name === role).length;
}

function assertNoHandOver(target: Harness): void {
  expect(target.labels.some(({ label }) => label === 'status:needs-human')).toBe(false);
  expect(target.comments.some((body) => body.startsWith(HAND_OVER))).toBe(false);
}

const RETRIED: Array<{ role: string; error: string; plan: Plan; expected: number }> = [
  { role: 'qa', error: CONNECT_TIMEOUT, plan: {}, expected: 2 },
  { role: 'implementer', error: INTERRUPTED, plan: {}, expected: 2 },
  {
    role: 'reviewer',
    error: REQUEST_TIMEOUT,
    plan: {
      config: { maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 1 },
      verdicts: [APPROVE],
    },
    expected: 2,
  },
  {
    role: 'fixer',
    error: CONNECT_TIMEOUT,
    plan: { config: { maxCommitFixes: 1 }, commits: ['lint fails', true] },
    expected: 2,
  },
  ...INTERRUPTED_STREAMS.map((error) => ({ role: 'implementer', error, plan: {}, expected: 2 })),
];

test.for(RETRIED)(
  'a user whose $role agent fails once with "$error" gets the agent run again and the issue done',
  TIMEOUT,
  async ({ role, error, plan, expected }, t) => {
    const target = await harness(t, plan);
    await failNetwork(t, target, { role, errors: [error] });
    const report = await target.run();
    expect(report.outcome).toBe('done');
    expect(calls(target, role)).toBe(expected);
    assertNoHandOver(target);
    const retry = target.events.find((record) => record.kind === 'agent.retry');
    expect(retry).toMatchObject({ issue: 7, role });
    expect(String(retry?.error)).toContain(error);
  },
);

test(
  'a user whose reviewer fails briefly in the last review round gets no review round spent on the failed try',
  TIMEOUT,
  async (t) => {
    const target = await harness(t, {
      config: { maxPreApprovalReviewRounds: 2, maxPostApprovalReviewRounds: 2 },
      verdicts: [changes('The count is wrong.'), APPROVE],
    });
    await failNetwork(t, target, { role: 'reviewer', errors: [REQUEST_TIMEOUT] });
    const report = await target.run();
    expect(report.outcome).toBe('done');
    expect(report.reviewRounds).toBe(2);
  },
);

test(
  'a user whose implementer fails briefly twice gets the issue handed over with the error of the second try',
  TIMEOUT,
  async (t) => {
    const target = await harness(t);
    await failNetwork(t, target, {
      role: 'implementer',
      errors: [REQUEST_TIMEOUT, INTERRUPTED],
    });
    const report = await target.run();
    expect(report.outcome).toBe('error');
    expect(report.handedOver).toBe(true);
    expect(report.reason).toBe(`The implementer agent failed: ${INTERRUPTED}`);
    expect(calls(target, 'implementer')).toBe(2);
    expect(target.labels.at(-1)?.label).toBe('status:needs-human');
    expect(target.comments.filter((body) => body.startsWith(HAND_OVER)).length).toBe(1);
  },
);

test(
  'a user whose implementer fails briefly and leaves edits gets the second try on the same commit, tracked edits, untracked files and untracked nested checkouts as the first',
  TIMEOUT,
  async (t) => {
    const { repo } = await clones();
    await git(repo.root, 'config', 'user.name', 't');
    await git(repo.root, 'config', 'user.email', 't@t');
    let implementing = false;
    const target = await harness(t, {
      root: repo.root,
      issue: { ...ISSUE, labels: [...ISSUE.labels, NO_FAILING_TEST_LABEL] },
      onEvent: (record) => {
        implementing ||= record.kind === 'implement.start';
      },
    });
    const leaveEdits = async (worktree: string) => {
      await writeFile(join(worktree, 'a.txt'), 'edited before\n');
      await writeFile(join(worktree, 'before.txt'), 'untracked before\n');
      await git(worktree, 'init', '-q', 'nested');
      await writeFile(join(worktree, 'nested', 'nested.txt'), 'nested before\n');
      await addSocketAndPipe(t, join(worktree, 'nested'));
    };
    const snapshot = async (worktree: string) => ({
      head: await git(worktree, 'rev-parse', 'HEAD'),
      status: await git(worktree, 'status', '--porcelain', '--untracked-files=all'),
      tracked: await readFile(join(worktree, 'a.txt'), 'utf8'),
      untracked: await readFile(join(worktree, 'before.txt'), 'utf8'),
      nested: await readFile(join(worktree, 'nested', 'nested.txt'), 'utf8'),
      nestedStatus: await git(join(worktree, 'nested'), 'status', '--porcelain'),
    });
    const tries: Array<Awaited<ReturnType<typeof snapshot>>> = [];
    Object.assign(target.context.ports, {
      addWorktree,
      commitAll,
      diff,
      diffFiles,
      discardChanges,
      findWorktree,
      holdNestedCheckouts,
      isDirty,
      latestSubject,
      removeWorktree,
      restoreEdits,
      revision: async (worktree: string) => {
        if (implementing) {
          implementing = false;
          await leaveEdits(worktree);
        }
        return revision(worktree);
      },
      saveEdits,
      setAside,
      squashOnto,
      pushToBase,
      worktreeTree,
    });
    const fakeAgent = target.context.ports.runAgent;
    target.context.ports.runAgent = async (recorder, request) => {
      if (request.name === 'implementer') {
        tries.push(await snapshot(request.cwd));
        await writeFile(join(request.cwd, 'implementer.txt'), 'done\n');
      }
      return fakeAgent(recorder, request);
    };
    await failNetwork(t, target, {
      role: 'implementer',
      errors: [INTERRUPTED],
      during: async ({ cwd }) => {
        tries.push(await snapshot(cwd));
        await writeFile(join(cwd, 'a.txt'), 'edited by the failed try\n');
        await writeFile(join(cwd, 'before.txt'), 'changed by the failed try\n');
        await writeFile(join(cwd, 'left-over.txt'), 'left over\n');
        await git(cwd, 'add', 'left-over.txt');
        await writeFile(join(cwd, 'nested', 'nested.txt'), 'changed by the failed try\n');
        await writeFile(join(cwd, 'nested', 'left-over.txt'), 'left over\n');
        await git(cwd, 'init', '-q', 'new-checkout');
      },
    });
    const report = await target.run();
    expect(report.outcome).toBe('done');
    expect(tries.length).toBe(2);
    expect(tries[1]).toStrictEqual(tries[0]);
  },
);

test(
  'a user who stops a run now while the worker waits to retry an agent gets a stopped run and no second try',
  TIMEOUT,
  async (t) => {
    const target: Harness = await harness(t, {
      onEvent: (record) => {
        if (record.kind === 'agent.retry') {
          target.stopNow();
        }
      },
    });
    await failNetwork(t, target, { role: 'implementer', errors: [REQUEST_TIMEOUT] });
    const report = await target.run();
    expect(report.outcome).toBe('stopped');
    expect(calls(target, 'implementer')).toBe(1);
  },
);

test(
  'a user who stops a run now as an agent fails briefly gets a stopped run and no second try',
  TIMEOUT,
  async (t) => {
    const target = await harness(t);
    await failNetwork(t, target, {
      role: 'implementer',
      errors: [REQUEST_TIMEOUT],
      during: async () => target.stopNow(),
    });
    const report = await target.run();
    expect(report.outcome).toBe('stopped');
    expect(calls(target, 'implementer')).toBe(1);
  },
);

test(
  'a user whose implementer changes HEAD and then fails briefly gets the issue handed over with no second try',
  TIMEOUT,
  async (t) => {
    const target = await harness(t, { selfCommit: 'implementer' });
    const fakeAgent = target.context.ports.runAgent;
    await failNetwork(t, target, {
      role: 'implementer',
      errors: [REQUEST_TIMEOUT],
      during: (request) => fakeAgent(target.context.recorder, request),
    });
    const report = await target.run();
    expect(report.reason).toBe('agent changed HEAD');
    expect(target.labels.at(-1)?.label).toBe('status:needs-human');
    expect(target.events.some((record) => record.kind === 'agent.retry')).toBe(false);
  },
);

test(
  'a user whose implementer fails with an invalid request gets the issue handed over with no second try',
  TIMEOUT,
  async (t) => {
    const target = await harness(t);
    await failNetwork(t, target, {
      role: 'implementer',
      errors: ['API Error: 400 invalid_request_error: messages: at least one message is required'],
    });
    const report = await target.run();
    expect(report.handedOver).toBe(true);
    expect(calls(target, 'implementer')).toBe(1);
    expect(target.events.some((record) => record.kind === 'agent.retry')).toBe(false);
  },
);

test('a user whose implementer runs out of agentTimeoutMinutes gets the issue handed over with no second try', async (t) => {
  const failure = 'The implementer agent did not finish in 1800000 ms.';
  const target = await harness(t, { agentFailures: [undefined, new Error(failure)] });
  const report = await target.run();
  expect(report.handedOver).toBe(true);
  expect(report.reason).toBe(failure);
  expect(calls(target, 'implementer')).toBe(1);
});

test('a user whose implementer fails with an account error that mentions a failed fetch gets no second try', async (t) => {
  const failure = new AccountError('implementer', 'rate_limit', CONNECT_TIMEOUT);
  const target = await harness(t, { agentFailures: [undefined, failure] });
  await expect(target.run()).rejects.toBe(failure);
  expect(calls(target, 'implementer')).toBe(1);
  expect(target.events.some((record) => record.kind === 'agent.retry')).toBe(false);
});
