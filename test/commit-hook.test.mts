import { expect, test, vi, type TestContext } from 'vitest';
import { stopChildren } from '../src/shared/children.mts';
import { HookError } from '../src/shared/git-commit.mts';
import type { IssueState } from '../src/shared/state.mts';
import { APPROVE, changes, type Harness, harness, ISSUE, roles } from './harness.mts';

test('a fixer repairing the implementer’s commit gets the hook output and commits the fix', async (t) => {
  const target = await harness(t, { commits: ['oxlint: publicProcedure is never used', true] });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'fixer', 'reviewer']);
  expect(target.prompts[2]!.prompt).toMatch(
    /^You are the fixer\. The harness could not commit the implementer’s work/m,
  );
  expect(target.prompts[2]!.prompt).toMatch(/oxlint: publicProcedure is never used/);
  expect(target.landed.length).toBe(1);
  expect(report.ciFixes).toBe(0);
});

test('a fixer repairing a prepare-commit-msg failure gets the hook output and supplies the new subject', async (t) => {
  const target = await harness(t, {
    commits: [
      new HookError('prepare-commit-msg: add a scope to the subject', 'prepare-commit-msg'),
      true,
    ],
    implementerText: ['commit: Bad subject'],
    fixerText: 'commit: fix: count the issues',
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.prompts[2]!.prompt).toMatch(/prepare-commit-msg: add a scope to the subject/);
  expect(target.messages[0]!).toMatch(/^Bad subject \(#7\)$/);
  expect(target.messages[1]!).toMatch(/^fix: count the issues \(#7\)$/);
});

test('a fixer repairing a rejected commit subject supplies the subject for the next commit', async (t) => {
  const target = await harness(t, {
    commits: [new HookError('commitlint: subject may not be empty', 'commit-msg'), true],
    implementerText: ['commit: Bad subject'],
    fixerText: 'commit: fix: count the issues',
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.messages[0]!).toMatch(/^Bad subject \(#7\)$/);
  expect(target.messages[1]!).toMatch(/^fix: count the issues \(#7\)$/);
});

test('a fixer who names no subject in a hook fix sees the next commit keep the earlier subject', async (t) => {
  const target = await harness(t, {
    commits: ['oxlint: x is never used', true],
    implementerText: ['commit: fix: count the issues'],
    fixerText: 'Fixed the lint error.',
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.messages[0]!).toMatch(/^fix: count the issues \(#7\)$/);
  expect(target.messages[1]!).toMatch(/^fix: count the issues \(#7\)$/);
});

test('a fixer whose subject a commit-msg hook rejects commits again with the subject from the fix', async (t) => {
  const target = await harness(t, {
    verdicts: [changes('Rename it.'), APPROVE],
    commits: [true, new HookError('commitlint: subject may not be empty', 'commit-msg'), true],
    fixerText: ['commit: Bad subject', 'commit: fix: rename the counter'],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.messages[1]!).toMatch(/^Bad subject \(#7\)$/);
  expect(target.messages[2]!).toMatch(/^fix: rename the counter \(#7\)$/);
});

test('a fixer whose commit fails in a hook gets the hook output and commits the fix', async (t) => {
  const target = await harness(t, {
    verdicts: [changes('Rename it.'), APPROVE],
    commits: [true, 'oxlint: x is never used', true],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual([
    'qa',
    'implementer',
    'reviewer',
    'fixer',
    'fixer',
    'reviewer',
  ]);
  expect(target.prompts[4]!.prompt).toMatch(/oxlint: x is never used/);
});

test('the worker hands the issue to a person once maxCommitFixes runs out on a commit that keeps failing in a hook', async (t) => {
  const target = await harness(t, {
    config: { maxCommitFixes: 1 },
    commits: ['lint fails', 'lint fails'],
  });
  const report = await target.run();
  expect(report.outcome).toBe('error');
  expect(report.reason!).toMatch(/lint fails/);
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'fixer']);
  expect(target.labels.at(-1)?.label).toBe('status:needs-human');
  expect((await target.state())?.commitFixes).toBe(1);
});

test('the worker reports an error without a commit fix when git itself refuses a commit', async (t) => {
  const target = await harness(t, {
    commits: [new Error('git add -A failed with code 128: index.lock exists')],
  });
  const report = await target.run();
  expect(report.outcome).toBe('error');
  expect(report.reason!).toMatch(/index\.lock exists/);
  expect(roles(target)).toStrictEqual(['qa', 'implementer']);
  expect((await target.state())?.commitFixes ?? 0).toBe(0);
});

function onCommitFix(target: Harness, act: () => Promise<void>): void {
  const runAgent = target.context.ports.runAgent;
  target.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'fixer') {
      await act();
    }
    return runAgent(recorder, request);
  };
}

async function resumeAfterCommitFix(t: TestContext, saved: IssueState | undefined) {
  const target = await harness(t, {
    saved,
    issue: { ...ISSUE, labels: ['status:in-progress'] },
    config: { maxCommitFixes: 1 },
    commits: ['lint fails', true],
  });
  const report = await target.run();
  return { target, report };
}

test('a user who stops a run now during the commit fix of the last allowed try gets the next run to run that commit fix before any hand-over', async (t) => {
  const first = await harness(t, { config: { maxCommitFixes: 1 }, commits: ['lint fails'] });
  onCommitFix(first, async () => {
    first.stopNow();
    throw new Error('The run stopped.');
  });
  expect((await first.run()).outcome).toBe('stopped');
  const { target, report } = await resumeAfterCommitFix(t, await first.state());
  expect(report.outcome).toBe('done');
  expect(roles(target).slice(0, 2)).toStrictEqual(['implementer', 'fixer']);
  expect(target.labels.some(({ label }) => label === 'status:needs-human')).toBe(false);
});

test('a user who interrupts the worker during the commit fix of the last allowed try gets the next run to run that commit fix before any hand-over', async (t) => {
  const first = await harness(t, { config: { maxCommitFixes: 1 }, commits: ['lint fails'] });
  let started = (): void => undefined;
  const commitFix = new Promise<void>((resolve) => {
    started = resolve;
  });
  onCommitFix(first, async () => {
    started();
    await new Promise<never>(() => undefined);
  });
  const kills = vi.spyOn(process, 'kill').mockImplementation((() => true) as never);
  void first.run();
  await commitFix;
  stopChildren('SIGINT');
  kills.mockRestore();
  const { target, report } = await resumeAfterCommitFix(t, await first.state());
  expect(report.outcome).toBe('done');
  expect(roles(target).slice(0, 2)).toStrictEqual(['implementer', 'fixer']);
  expect(target.labels.some(({ label }) => label === 'status:needs-human')).toBe(false);
});
