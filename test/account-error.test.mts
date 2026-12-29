import { expect, test, type TestContext } from 'vitest';
import { runAgent as runClaude } from '../src/worker/agents.mts';
import { message } from '../src/shared/errors.mts';
import { runIssues } from '../src/worker/loop.mts';
import { pendingIssues } from '../src/worker/pending.mts';
import { processIssue } from '../src/worker/pipeline.mts';
import { fakeClaude } from './fake-claude.mts';
import { HARNESS_COMMANDS, type Harness, harness, ISSUE, roles } from './harness.mts';

const NO_CREDIT = 'Your credit balance is too low to access the Anthropic API.';

const PROMPT_TOO_LONG = 'prompt is too long: 250000 tokens > 200000 maximum';

const HAND_OVER = '### next-issue · Hand-over: needs help';

type Failing = { role: string; call?: number; issue?: number; error?: string };

async function failAgent(t: TestContext, target: Harness, failing: Failing): Promise<void> {
  const { role, call = 1, issue = ISSUE.number, error = NO_CREDIT } = failing;
  const claude = await fakeClaude([{ error }]);
  t.onTestFinished(claude.close);
  const { ports } = target.context;
  const fakeAgent = ports.runAgent;
  let calls = 0;
  ports.runAgent = async (recorder, request) => {
    if (request.name !== role || !request.prompt.includes(`# Issue #${issue}`)) {
      return fakeAgent(recorder, request);
    }
    calls += 1;
    return calls === call
      ? runClaude(recorder, {
          ...request,
          cli: 'claude',
          cwd: claude.root,
          runtime: claude.request.runtime,
        })
      : fakeAgent(recorder, request);
  };
}

function accountError(role: string): RegExp {
  return new RegExp(`^The ${role} agent failed with the account error billing_error: `);
}

function assertNoHandOver(target: Harness): void {
  expect(target.labels.some(({ label }) => label === 'status:needs-human')).toBe(false);
  expect(target.comments.some((body) => body.startsWith(HAND_OVER))).toBe(false);
  expect(target.events.some((record) => record.kind === 'hand-over')).toBe(false);
}

test('a user whose implementer fails with the account error billing_error gets no hand-over, and the issue keeps its state file, branch, worktree and status label', async (t) => {
  const target = await harness(t);
  await failAgent(t, target, { role: 'implementer' });
  await expect(target.run()).rejects.toThrow(
    expect.objectContaining({ message: expect.stringMatching(accountError('implementer')) }),
  );
  assertNoHandOver(target);
  const state = (await target.state())!;
  expect(state.phase).toBe('claimed');
  expect(state.handedOver).toBe(undefined);
  expect(state.pendingHandOver).toBe(undefined);
  expect(target.deleted).toStrictEqual([]);
  expect(target.remoteDeleted).toStrictEqual([]);
  const { ports, repo } = target.context;
  expect(await ports.findWorktree(repo, ISSUE.number, state.branch)).not.toBe(undefined);
  expect(target.labels.at(-1)?.label).toBe('status:in-progress');
  const stopped = target.events.find((record) => record.kind === 'issue.stop');
  expect(String(stopped?.reason)).toMatch(accountError('implementer'));
});

test('a user whose reviewer fails with an account error in the last review round gets the round given back, and the next run resumes the issue at that review', async (t) => {
  const config = { maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 1 };
  const first = await harness(t, { config });
  await failAgent(t, first, { role: 'reviewer' });
  await expect(first.run()).rejects.toThrow(
    expect.objectContaining({ message: expect.stringMatching(accountError('reviewer')) }),
  );
  assertNoHandOver(first);
  const saved = (await first.state())!;
  expect(saved.phase).toBe('review');
  expect(saved.reviewRounds).toBe(0);
  expect(first.labels.at(-1)?.label).toBe('status:in-review');
  const next = await harness(t, {
    saved,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    config,
  });
  const report = await next.run();
  expect(report.outcome).toBe('done');
  expect(roles(next)).toStrictEqual(['reviewer']);
  expect(next.closed).toStrictEqual([7]);
});

test('a user whose fixer of the failed checks on main fails with an account error gets the check fix given back and no revert, and the next run fixes the checks', async (t) => {
  const config = { maxCiFixes: 1 };
  const first = await harness(t, { config, baseChecks: ['fail'] });
  await failAgent(t, first, { role: 'fixer' });
  await expect(first.run()).rejects.toThrow(
    expect.objectContaining({ message: expect.stringMatching(accountError('fixer')) }),
  );
  assertNoHandOver(first);
  const saved = (await first.state())!;
  expect(saved.ciFixes).toBe(0);
  expect(first.reverts).toStrictEqual([]);
  const next = await harness(t, {
    saved,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    config,
    baseMoved: true,
    baseChecks: ['fail', 'pass'],
  });
  const report = await next.run();
  expect(report.outcome).toBe('done');
  expect(roles(next)).toStrictEqual(['fixer']);
  assertNoHandOver(next);
});

test('a user whose commit fix agent fails with an account error in the last allowed try gets the commit fix given back, and the next run runs that commit fix', async (t) => {
  const config = { maxCommitFixes: 1 };
  const first = await harness(t, { config, commits: ['lint fails'] });
  await failAgent(t, first, { role: 'fixer' });
  await expect(first.run()).rejects.toThrow(
    expect.objectContaining({ message: expect.stringMatching(accountError('fixer')) }),
  );
  assertNoHandOver(first);
  const saved = (await first.state())!;
  expect(saved.commitFixes ?? 0).toBe(0);
  const next = await harness(t, {
    saved,
    issue: { ...ISSUE, labels: ['status:in-progress'] },
    config,
    commits: ['lint fails', true],
  });
  const report = await next.run();
  expect(report.outcome).toBe('done');
  expect(roles(next).slice(0, 2)).toStrictEqual(['implementer', 'fixer']);
  assertNoHandOver(next);
});

test('a user with concurrency 2 whose implementer fails with an account error gets no new issue claimed, the other running issue ended and then the run failed with the role and the error value', async (t) => {
  const open = [7, 8, 9].map((number) => ({
    ...ISSUE,
    number,
    createdAt: `2026-01-0${number}T00:00:00Z`,
  }));
  let ended = (): void => undefined;
  const firstEnded = new Promise<void>((resolve) => {
    ended = resolve;
  });
  const target = await harness(t, {
    open,
    onEvent: (record) => {
      if (record.issue === 7 && (record.kind === 'issue.stop' || record.kind === 'issue.error')) {
        ended();
      }
    },
  });
  await failAgent(t, target, { role: 'implementer' });
  const { context } = target;
  const runAgent = context.ports.runAgent;
  context.ports.runAgent = async (recorder, request) => {
    if (request.prompt.includes('# Issue #8')) {
      await firstEnded;
    }
    return runAgent(recorder, request);
  };
  const result = await runIssues({
    issues: () => pendingIssues(context),
    process: (issue, slot) => processIssue(context, issue, slot),
    stop: () => false,
    concurrency: 2,
  });
  expect(message(result.crash?.failure)).toMatch(accountError('implementer'));
  expect(result.reports.map((report) => [report.issue, report.outcome])).toStrictEqual([
    [8, 'done'],
  ]);
  expect(
    target.events
      .filter((record) => record.kind === 'issue.start')
      .map((record) => record.issue)
      .sort((left, right) => Number(left) - Number(right)),
  ).toStrictEqual([7, 8]);
  assertNoHandOver(target);
});

test('a user whose implementer fails with the error invalid_request still gets the issue handed over with the label and the comment', async (t) => {
  const target = await harness(t);
  await failAgent(t, target, { role: 'implementer', error: PROMPT_TOO_LONG });
  const report = await target.run();
  expect(report.outcome).toBe('error');
  expect(report.handedOver).toBe(true);
  expect(String(report.reason)).toMatch(/^The implementer agent failed: Prompt is too long/);
  expect(target.labels.at(-1)?.label).toBe('status:needs-human');
  expect(target.comments.filter((body) => body.startsWith(HAND_OVER)).length).toBe(1);
  expect((await target.state())?.handedOver).toBe(true);
});

test('a user whose fixer of a failed test after the implementer fails with an account error gets the check fix given back and the next run fixes the test', async (t) => {
  const config = {
    maxCiFixes: 1,
    commands: { ...HARNESS_COMMANDS, testChanged: 'vitest --changed' },
  };
  const first = await harness(t, { config, checkCodes: [1] });
  await failAgent(t, first, { role: 'fixer' });
  await expect(first.run()).rejects.toThrow(
    expect.objectContaining({ message: expect.stringMatching(accountError('fixer')) }),
  );
  const saved = (await first.state())!;
  expect(saved.ciFixes).toBe(0);
  const next = await harness(t, {
    root: first.context.repo.root,
    saved,
    issue: { ...ISSUE, labels: ['status:in-progress'] },
    config,
    checkCodes: [1, 0],
  });
  const report = await next.run();
  expect(report.outcome).toBe('done');
  expect(report.ciFixes).toBe(1);
  expect(roles(next)).toStrictEqual(['fixer', 'reviewer']);
});
