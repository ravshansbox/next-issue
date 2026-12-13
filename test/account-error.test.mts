import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { runAgent as runClaude } from '../src/worker/agents.mts';
import { message } from '../src/shared/errors.mts';
import { runIssues } from '../src/worker/loop.mts';
import { pendingIssues } from '../src/worker/pending.mts';
import { processIssue } from '../src/worker/pipeline.mts';
import { fakeClaude } from './fake-claude.mts';
import { type Harness, harness, ISSUE, roles } from './harness.mts';

const NO_CREDIT = 'Your credit balance is too low to access the Anthropic API.';

const PROMPT_TOO_LONG = 'prompt is too long: 250000 tokens > 200000 maximum';

const HAND_OVER = '### next-issue · Hand-over: needs help';

type Failing = { role: string; call?: number; issue?: number; error?: string };

async function failAgent(t: TestContext, target: Harness, failing: Failing): Promise<void> {
  const { role, call = 1, issue = ISSUE.number, error = NO_CREDIT } = failing;
  const claude = await fakeClaude([{ error }]);
  t.after(claude.close);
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
  assert.equal(
    target.labels.some(({ label }) => label === 'status:needs-human'),
    false,
  );
  assert.equal(
    target.comments.some((body) => body.startsWith(HAND_OVER)),
    false,
  );
  assert.equal(
    target.events.some((record) => record.kind === 'hand-over'),
    false,
  );
}

test('a user whose implementer fails with the account error billing_error gets no hand-over, and the issue keeps its state file, branch, worktree and status label', async (t) => {
  const target = await harness(t);
  await failAgent(t, target, { role: 'implementer' });
  await assert.rejects(target.run(), { message: accountError('implementer') });
  assertNoHandOver(target);
  const state = (await target.state())!;
  assert.equal(state.phase, 'claimed');
  assert.equal(state.handedOver, undefined);
  assert.equal(state.pendingHandOver, undefined);
  assert.deepEqual(target.deleted, []);
  assert.deepEqual(target.remoteDeleted, []);
  const { ports, repo } = target.context;
  assert.notEqual(await ports.findWorktree(repo, ISSUE.number, state.branch), undefined);
  assert.equal(target.labels.at(-1)?.label, 'status:in-progress');
  const stopped = target.events.find((record) => record.kind === 'issue.stop');
  assert.match(String(stopped?.reason), accountError('implementer'));
});

test('a user whose reviewer fails with an account error in the last review round gets the round given back, and the next run resumes the issue at that review', async (t) => {
  const config = { maxReviewRounds: 1 };
  const first = await harness(t, { config });
  await failAgent(t, first, { role: 'reviewer' });
  await assert.rejects(first.run(), { message: accountError('reviewer') });
  assertNoHandOver(first);
  const saved = (await first.state())!;
  assert.equal(saved.phase, 'review');
  assert.equal(saved.reviewRounds, 0);
  assert.equal(first.labels.at(-1)?.label, 'status:in-review');
  const next = await harness(t, {
    saved,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    config,
  });
  const report = await next.run();
  assert.equal(report.outcome, 'done');
  assert.deepEqual(roles(next), ['reviewer']);
  assert.deepEqual(next.closed, [7]);
});

test('a user whose fixer of the failed checks on main fails with an account error gets the check fix given back and no revert, and the next run fixes the checks', async (t) => {
  const config = { maxCiFixes: 1 };
  const first = await harness(t, { config, baseChecks: ['fail'] });
  await failAgent(t, first, { role: 'fixer' });
  await assert.rejects(first.run(), { message: accountError('fixer') });
  assertNoHandOver(first);
  const saved = (await first.state())!;
  assert.equal(saved.ciFixes, 0);
  assert.deepEqual(first.reverts, []);
  const next = await harness(t, {
    saved,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    config,
    baseMoved: true,
    baseChecks: ['fail', 'pass'],
  });
  const report = await next.run();
  assert.equal(report.outcome, 'done');
  assert.deepEqual(roles(next), ['fixer']);
  assertNoHandOver(next);
});

test('a user whose commit fix agent fails with an account error in the last allowed try gets the commit fix given back, and the next run runs that commit fix', async (t) => {
  const config = { maxCommitFixes: 1 };
  const first = await harness(t, { config, commits: ['lint fails'] });
  await failAgent(t, first, { role: 'implementer', call: 2 });
  await assert.rejects(first.run(), { message: accountError('implementer') });
  assertNoHandOver(first);
  const saved = (await first.state())!;
  assert.equal(saved.commitFixes ?? 0, 0);
  const next = await harness(t, {
    saved,
    issue: { ...ISSUE, labels: ['status:in-progress'] },
    config,
    commits: ['lint fails', true],
  });
  const report = await next.run();
  assert.equal(report.outcome, 'done');
  assert.deepEqual(roles(next).slice(0, 2), ['implementer', 'implementer']);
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
  assert.match(message(result.crash?.failure), accountError('implementer'));
  assert.deepEqual(
    result.reports.map((report) => [report.issue, report.outcome]),
    [[8, 'done']],
  );
  assert.deepEqual(
    target.events
      .filter((record) => record.kind === 'issue.start')
      .map((record) => record.issue)
      .sort((left, right) => Number(left) - Number(right)),
    [7, 8],
  );
  assertNoHandOver(target);
});

test('a user whose implementer fails with the error invalid_request still gets the issue handed over with the label and the comment', async (t) => {
  const target = await harness(t);
  await failAgent(t, target, { role: 'implementer', error: PROMPT_TOO_LONG });
  const report = await target.run();
  assert.equal(report.outcome, 'error');
  assert.equal(report.handedOver, true);
  assert.match(String(report.reason), /^The implementer agent failed: Prompt is too long/);
  assert.equal(target.labels.at(-1)?.label, 'status:needs-human');
  assert.equal(target.comments.filter((body) => body.startsWith(HAND_OVER)).length, 1);
  assert.equal((await target.state())?.handedOver, true);
});
