import { expect, test } from 'vitest';
import { processIssue } from '../src/worker/pipeline.mts';
import { readState, type IssueState, writeState } from '../src/shared/state.mts';
import {
  APPROVE,
  commentFails,
  harness,
  ISSUE,
  type Plan,
  PUSH_REJECTED,
  roles,
} from './harness.mts';
import type { IssueReport } from '../src/shared/summary.mts';

test('a user whose change is approved gets it pushed to the base branch as one commit, the issue closed and done', async (t) => {
  const target = await harness(t, { implementerText: ['Done.\ncommit: feat: add the flag'] });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.landed).toStrictEqual(['2']);
  expect(target.messages.at(-1)!).toMatch(/^feat: add the flag \(#7\)$/);
  expect(target.closed).toStrictEqual([7]);
  expect(target.labels.at(-1)!.label).toBe('status:done');
});

test('a user whose change lands sees the wait for the checks on the base branch logged as the ci-checks step', async (t) => {
  const target = await harness(t);
  await target.run();
  const kinds = target.events.map((event) => event.kind);
  expect(kinds.includes('ci-checks.end')).toBeTruthy();
  expect(kinds.includes('ci-checks.state')).toBeTruthy();
});

test('a user whose base branch moves during the push gets the change rebased and pushed again', async (t) => {
  const target = await harness(t, { pushRejects: 1 });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.baseMerges).toBe(2);
  expect(target.landed).toStrictEqual(['3']);
  expect(report.ciFixes).toBe(0);
});

test('a user whose push to the base branch lands but reports a failure gets the checks of the landed commit awaited and the issue done', async (t) => {
  const target = await harness(t, { pushLandsAndFails: true });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.baseMerges).toBe(1);
  expect(target.landed).toStrictEqual(['2']);
  expect(target.baseWaits).toStrictEqual(['2']);
  expect(target.closed).toStrictEqual([7]);
});

test('a user whose push to the base branch lands but reports a failure and whose checks then fail gets the change reverted and the run goes on', async (t) => {
  const target = await harness(t, {
    pushLandsAndFails: true,
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('check budget');
  expect(report.halt).toBe(undefined);
  expect(target.reverts.map((entry) => entry.shas)).toStrictEqual([['2']]);
});

test('a user whose push to the base branch reports a failure and whose fetch of the base then fails gets the issue handed over, the commit kept and the run halted', async (t) => {
  const first = await harness(t, { pushLandsAndFails: true, baseFetchFails: true });
  const report = await first.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('push unknown');
  expect(report.halt).toBe(true);
  const saved = await first.state();
  expect(saved?.pushing).toBe('2');
  const target = await harness(t, { saved, issue: { ...ISSUE, labels: [] }, baseMoved: true });
  expect((await target.run()).outcome).toBe('done');
  expect(roles(target)).toStrictEqual([]);
  expect(target.baseWaits).toStrictEqual(['2']);
});

test('a user who stops the run after the revert of main reaches the base and then resumes gets the issue handed over with the revert reported and no second revert', async (t) => {
  const first = await harness(t, {
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
    revertLandsAndStops: true,
  });
  expect((await first.run()).outcome).toBe('stopped');
  const saved = await first.state();
  const target = await harness(t, {
    saved,
    issue: { ...ISSUE, labels: [] },
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
    revertFails: true,
  });
  target.context.ports.isOnBase = async (_worktree, _base, _remote, sha) =>
    sha === saved?.reverting;
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.halt).toBe(undefined);
  expect(target.baseWaits).toStrictEqual([]);
  expect(target.reverts).toStrictEqual([]);
  expect(target.comments.at(-1)!).toMatch(
    /needs help\n\nThe run stopped during the revert of the change on main\. The harness reverted the change on main\.$/,
  );
  const state = await target.state();
  expect(state?.landed).toBe(undefined);
  expect(state?.reverting).toBe(undefined);
});

test('a user who stops the run before the revert of main reaches the base and then resumes gets the change reverted again and the run goes on', async (t) => {
  const first = await harness(t, {
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
    revertLandsAndStops: true,
  });
  expect((await first.run()).outcome).toBe('stopped');
  const saved = await first.state();
  const target = await harness(t, {
    saved,
    issue: { ...ISSUE, labels: [] },
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
    baseMoved: true,
  });
  target.context.ports.isOnBase = async (_worktree, _base, _remote, sha) =>
    target.landed.includes(sha);
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('check budget');
  expect(report.halt).toBe(undefined);
  expect(target.reverts.map((entry) => entry.shas)).toStrictEqual([['2']]);
  const state = await target.state();
  expect(state?.landed).toBe(undefined);
  expect(state?.reverting).toBe(undefined);
});

test('a user whose push to the base branch reports a failure, whose fetch of the base fails and whose hand-over fails gets the run halted with both reasons', async (t) => {
  const target = await harness(t, { pushLandsAndFails: true, baseFetchFails: true });
  commentFails(target, 'gh: could not resolve host');
  const report = await target.run();
  expect(report.outcome).toBe('error');
  expect(report.reason).toBe('push unknown; the hand-over failed: gh: could not resolve host');
  expect(report.halt).toBe(true);
  expect(
    target.events
      .filter((record) => record.kind === 'hand-over.error')
      .map((record) => [record.reason, record.error]),
  ).toStrictEqual([['push unknown', 'gh: could not resolve host']]);
});

test('a user whose push to the base branch keeps failing gets the issue handed over', async (t) => {
  const target = await harness(t, { pushRejects: 3 });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('push failed');
  expect(target.closed).toStrictEqual([]);
  expect(target.baseMerges).toBe(3);
  expect(target.comments.at(-1)!).toMatch(
    /The push to main failed 3 times\. The last error of git:\n\n```\n! \[rejected\] HEAD -> main \(fetch first\)\n```/,
  );
});

test('a user whose push to the base branch is refused while the base stays put gets the issue handed over at once with the error of git and the checks run once', async (t) => {
  const target = await harness(t, {
    pushRefused: 'remote: Permission to acme/tool.git denied to bot.',
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('push failed');
  expect(target.checks.length).toBe(2);
  expect(target.baseMerges).toBe(1);
  expect(target.landed).toStrictEqual([]);
  expect(target.comments.at(-1)!).toMatch(
    /needs help\n\nThe push to main failed, and main did not move, so the harness did not try again\. The error of git:\n\n```\nremote: Permission to acme\/tool\.git denied to bot\.\n```/,
  );
});

test('a user whose push is refused with no error from git gets a hand-over that names no error of git', async (t) => {
  const target = await harness(t, { pushRefused: '' });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(target.comments.at(-1)!).toMatch(
    /needs help\n\nThe push to main failed, and main did not move, so the harness did not try again\.$/,
  );
});

test('a user whose checks on main fail once and pass on the rerun gets the issue done with no fixer', async (t) => {
  const target = await harness(t, { baseChecks: ['fail'], rerunChecks: ['pass'] });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(report.ciFixes).toBe(0);
  expect(target.reruns).toStrictEqual(['2']);
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer']);
  expect(target.reverts).toStrictEqual([]);
  expect(
    target.events.some((event) => event.kind === 'ci-checks.rerun' && event.sha === '2'),
  ).toBeTruthy();
});

test('a user whose checks on main fail again on the rerun gets the fixer only after the second failure', async (t) => {
  const target = await harness(t, {
    baseChecks: ['fail', 'pass'],
    fixerText: 'Done.\ncommit: fix: repair main',
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.reruns).toStrictEqual(['2']);
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer', 'fixer']);
});

test('a user whose failed jobs on main cannot be rerun gets the fixer for the red build', async (t) => {
  const target = await harness(t, {
    baseChecks: ['fail', 'pass'],
    rerunFails: true,
    fixerText: 'Done.\ncommit: fix: repair main',
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer', 'fixer']);
  expect(target.events.some((event) => event.kind === 'ci-checks.rerun-failed')).toBeTruthy();
});

test('a user whose checks on main fail after the landing gets the fix landed the same way', async (t) => {
  const target = await harness(t, {
    baseChecks: ['fail', 'pass'],
    fixerText: 'Done.\ncommit: fix: repair main',
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(report.ciFixes).toBe(1);
  expect(target.landed).toStrictEqual(['2', '4']);
  expect(target.baseWaits).toStrictEqual(['2', '4']);
  expect(target.messages.at(-1)!).toMatch(/^fix: repair main \(#7\)$/);
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer', 'fixer']);
  expect(target.prompts[3]!.prompt).toMatch(/The checks on main failed after the change landed/);
  expect(target.prompts[3]!.prompt).toMatch(/the failed main logs/);
  expect(target.reverts).toStrictEqual([]);
});

test('a user whose issue title holds a closing keyword gets a revert on main that closes no issue', async (t) => {
  const target = await harness(t, {
    issue: { ...ISSUE, title: 'Crash fixes #12' },
    baseChecks: ['fail'],
    fixerText: 'unrelated: the server does not mount the release',
  });
  await target.run();
  expect(target.reverts).toStrictEqual([{ shas: ['2'], message: 'revert: Crash (#7)' }]);
});

test('a user whose checks on main fail for an unrelated reason gets the change reverted, the issue handed over and the run halted', async (t) => {
  const target = await harness(t, {
    baseChecks: ['fail'],
    fixerText: 'unrelated: the server does not mount the release',
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('unrelated failure');
  expect(report.halt).toBe(true);
  expect(target.reverts).toStrictEqual([{ shas: ['2'], message: 'revert: Add a flag (#7)' }]);
  expect(target.comments.at(-1)!).toMatch(
    /needs help\n\nThe checks on main fail for a reason this change did not cause: .* The harness reverted the change on main\./,
  );
  expect((await target.state())?.landed).toBe(undefined);
  expect(target.closed).toStrictEqual([]);
});

test('a user whose fixer calls a failure in a test file that the change added unrelated gets the claim refused and another fix round', async (t) => {
  const target = await harness(t, {
    baseChecks: ['fail', 'pass'],
    baseLogs: 'not ok 3 - /home/runner/work/tool/tool/test/local-checks.test.mts:126:5',
    changedFiles: ['src/local-checks.mts', 'test/local-checks.test.mts'],
    fixerText: [
      'unrelated: serve.test.mts is a known flaky test',
      'Done.\ncommit: fix: repair the new test',
    ],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(report.ciFixes).toBe(2);
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer', 'fixer', 'fixer']);
  expect(target.prompts[4]!.prompt).toMatch(
    /the failed logs name a file of this change, so the failure is not unrelated:\n```untrusted\ntest\/local-checks\.test\.mts\n```/,
  );
  expect(target.reverts).toStrictEqual([]);
});

test('a user whose fixer calls a failure unrelated when the failed logs name a changed file whose path starts with a space gets the claim refused and another fix round', async (t) => {
  const target = await harness(t, {
    baseChecks: ['fail', 'pass'],
    baseLogs: 'not ok 3 - /home/runner/work/tool/tool/ spaced.test.mts:12:5',
    changedFiles: [' spaced.test.mts'],
    fixerText: [
      'unrelated: spaced.test.mts is flaky',
      'Done.\ncommit: fix: repair the spaced test',
    ],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(report.ciFixes).toBe(2);
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer', 'fixer', 'fixer']);
  expect(target.prompts[4]!.prompt).toMatch(
    /the failed logs name a file of this change, so the failure is not unrelated:\n```untrusted\n spaced\.test\.mts\n```/,
  );
});

test('a user whose fixer calls a failure unrelated when the failed logs name a tail of a changed file with no folder before it gets the claim refused and another fix round', async (t) => {
  const target = await harness(t, {
    baseChecks: ['fail', 'pass'],
    baseLogs: 'error at src/index.ts:12',
    changedFiles: ['packages/b/src/index.ts'],
    fixerText: ['unrelated: index.ts is flaky', 'Done.\ncommit: fix: repair the index'],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(report.ciFixes).toBe(2);
  expect(target.prompts[4]!.prompt).toMatch(
    /the failed logs name a file of this change, so the failure is not unrelated:\n```untrusted\npackages\/b\/src\/index\.ts\n```/,
  );
});

test('a user whose fixer calls a failure unrelated when the failed logs name a file of the same tail in another folder gets the change reverted and the issue handed over', async (t) => {
  const target = await harness(t, {
    baseChecks: ['fail'],
    baseLogs: 'not ok 3 - /home/runner/work/tool/tool/packages/a/src/index.ts:12:5',
    changedFiles: ['packages/b/src/index.ts'],
    fixerText: 'unrelated: packages/a is a known flaky test',
  });
  const report = await target.run();
  expect(report.reason).toBe('unrelated failure');
  expect(report.ciFixes).toBe(1);
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer', 'fixer']);
  expect(target.reverts.map((entry) => entry.shas)).toStrictEqual([['2']]);
});

for (const [changed, where, baseLogs] of [
  ['package.json', 'alone', 'npm error JSON.parse package.json: Unexpected token'],
  ['package.json', 'after ./', 'npm error JSON.parse ./package.json: Unexpected token'],
  [
    'package.json',
    'by the checkout path',
    'npm error JSON.parse /home/runner/work/tool/tool/package.json',
  ],
  [
    'package.json',
    'by the checkout path in another case',
    'npm error JSON.parse /home/runner/work/Tool/Tool/package.json',
  ],
  ['src/index.ts', 'after ./', 'not ok 3 - ./src/index.ts:3:5'],
]) {
  test(`a user whose fixer calls a failure unrelated when the failed logs name the changed ${changed} ${where} gets the claim refused and another fix round`, async (t) => {
    const target = await harness(t, {
      baseChecks: ['fail', 'pass'],
      baseLogs,
      changedFiles: [changed],
      fixerText: ['unrelated: npm is flaky', 'Done.\ncommit: fix: repair the manifest'],
    });
    const report = await target.run();
    expect(report.outcome).toBe('done');
    expect(report.ciFixes).toBe(2);
    expect(target.prompts[4]!.prompt).toMatch(
      new RegExp(
        `the failed logs name a file of this change, so the failure is not unrelated:\\n\`\`\`untrusted\\n${changed.replaceAll('.', '\\.')}\\n\`\`\``,
      ),
    );
  });
}

for (const [changed, baseLogs] of [
  ['package.json', 'error in /home/runner/work/tool/tool/node_modules/left-pad/package.json'],
  ['src/index.ts', 'not ok 3 - packages/other/src/index.ts:12:5'],
]) {
  test(`a user whose fixer calls a failure unrelated when the failed logs name ${changed} only inside another folder gets the change reverted and the issue handed over`, async (t) => {
    const target = await harness(t, {
      baseChecks: ['fail'],
      baseLogs,
      changedFiles: [changed],
      fixerText: 'unrelated: the failure is in another package',
    });
    const report = await target.run();
    expect(report.reason).toBe('unrelated failure');
    expect(report.ciFixes).toBe(1);
    expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer', 'fixer']);
  });
}

test('a user whose fixer calls a failure unrelated and whose read of the changed files then fails gets the change reverted and the issue handed over', async (t) => {
  const target = await harness(t, {
    baseChecks: ['fail'],
    fixerText: 'unrelated: serve.test.mts is a known flaky test',
  });
  target.context.ports.changedFiles = async () => {
    throw new Error('git: bad object 2');
  };
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('files error');
  expect(target.reverts.map((entry) => entry.shas)).toStrictEqual([['2']]);
  expect(target.comments.at(-1)!).toMatch(
    /needs help\n\nThe read of the files of the change failed: git: bad object 2\. The harness reverted the change on main\./,
  );
});

test('a user whose fixer calls a failure in a file the change did not touch unrelated gets the change reverted and the issue handed over', async (t) => {
  const target = await harness(t, {
    baseChecks: ['fail'],
    baseLogs: 'not ok 3 - /home/runner/work/tool/tool/test/serve.test.mts:40:5',
    changedFiles: ['src/local-checks.mts', 'test/local-checks.test.mts'],
    fixerText: 'unrelated: serve.test.mts is a known flaky test',
  });
  const report = await target.run();
  expect(report.reason).toBe('unrelated failure');
  expect(report.ciFixes).toBe(1);
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer', 'fixer']);
  expect(target.reverts.map((entry) => entry.shas)).toStrictEqual([['2']]);
});

test('a user whose fix for main conflicts with the base after the check budget is used up gets the change reverted and the issue handed over', async (t) => {
  const target = await harness(t, {
    config: { maxCiFixes: 1 },
    baseChecks: ['fail'],
    merges: [undefined, ['src/a.ts']],
    fixerText: 'Done.\ncommit: fix: repair main',
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('merge conflict');
  expect(report.halt).toBe(undefined);
  expect(target.reverts.map((entry) => entry.shas)).toStrictEqual([['2']]);
  expect(target.head()).toBe('5');
  const handOvers = target.comments.filter((comment) => /needs help/.test(comment));
  expect(handOvers.length).toBe(1);
  expect(handOvers[0]!).toMatch(
    /limit of 1 check fixes was reached\. The harness reverted the change on main\./,
  );
});

test('a user whose fixer leaves a conflict of the fix for main unresolved gets the change reverted', async (t) => {
  const target = await harness(t, {
    baseChecks: ['fail'],
    merges: [undefined, ['src/a.ts']],
    mergeResolved: false,
    fixerText: 'Done.\ncommit: fix: repair main',
  });
  const report = await target.run();
  expect(report.reason).toBe('merge conflict');
  expect(target.reverts.map((entry) => entry.shas)).toStrictEqual([['2']]);
  expect(target.comments.at(-1)!).toMatch(/unresolved\. The harness reverted the change on main\./);
});

test('a user whose fix for main cannot be pushed gets the change reverted', async (t) => {
  const target = await harness(t, {
    baseChecks: ['fail'],
    fixerText: 'Done.\ncommit: fix: repair main',
  });
  const ports = target.context.ports;
  const pushToBase = ports.pushToBase;
  ports.pushToBase = async (...args) =>
    target.landed.length > 0 ? { pushed: false, error: PUSH_REJECTED } : pushToBase(...args);
  const report = await target.run();
  expect(report.reason).toBe('push failed');
  expect(target.reverts.map((entry) => entry.shas)).toStrictEqual([['2']]);
  expect(target.comments.at(-1)!).toMatch(
    /failed 3 times\. The last error of git:\n\n```\n.+\n```\n The harness reverted the change on main\./,
  );
});

function revertThrows(target: Awaited<ReturnType<typeof harness>>) {
  target.context.ports.revertOnBase = async () => {
    throw new Error('git: fetch failed');
  };
}

test('a user whose fix for main cannot be pushed and whose revert throws gets the landed commits kept, the issue handed over and the run halted', async (t) => {
  const target = await harness(t, {
    baseChecks: ['fail'],
    fixerText: 'Done.\ncommit: fix: repair main',
  });
  const ports = target.context.ports;
  const pushToBase = ports.pushToBase;
  ports.pushToBase = async (...args) =>
    target.landed.length > 0 ? { pushed: false, error: PUSH_REJECTED } : pushToBase(...args);
  revertThrows(target);
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('push failed');
  expect(report.halt).toBe(true);
  expect(target.comments.at(-1)!).toMatch(
    /needs help\n\nThe push to main failed 3 times\. The last error of git:\n\n```\n.+\n```\n The revert of the change on main failed: git: fetch failed\. The landed commits stay on main\./,
  );
  expect((await target.state())?.landed).toStrictEqual(['2']);
});

test('a user whose push of the fix for main reports a failure and whose fetch of the base fails gets no revert pushed, the issue handed over and the fix checks awaited on resume', async (t) => {
  const first = await harness(t, {
    baseChecks: ['fail'],
    fixerText: 'Done.\ncommit: fix: repair main',
  });
  const ports = first.context.ports;
  const pushToBase = ports.pushToBase;
  ports.pushToBase = async (...args) => {
    const fix = first.landed.length > 0;
    const push = await pushToBase(...args);
    return fix ? { pushed: false, error: PUSH_REJECTED } : push;
  };
  ports.isOnBase = async () => {
    throw new Error('fetch failed');
  };
  const report = await first.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('push unknown');
  expect(report.halt).toBe(true);
  expect(first.reverts).toStrictEqual([]);
  expect(first.comments.at(-1)!).not.toMatch(/reverted/);
  const saved = await first.state();
  expect(saved?.landed).toStrictEqual(['2']);
  const fix = saved?.pushing;
  expect(fix).toBe(first.landed.at(-1));
  const target = await harness(t, { saved, issue: { ...ISSUE, labels: [] }, baseMoved: true });
  expect((await target.run()).outcome).toBe('done');
  expect(target.reverts).toStrictEqual([]);
  expect(target.baseWaits).toStrictEqual([fix]);
});

async function fixLandingFails(t: Parameters<typeof harness>[0], options = {}) {
  const target = await harness(t, {
    baseChecks: ['fail'],
    fixerText: 'Done.\ncommit: fix: repair main',
    ...options,
  });
  const ports = target.context.ports;
  const startMerge = ports.startMerge;
  ports.startMerge = async (...args) => {
    if (target.landed.length > 0) {
      throw new Error('git: merge failed');
    }
    return startMerge(...args);
  };
  return target;
}

test('a user whose landing of the fix for main fails with an error gets the change reverted, the issue handed over and the run goes on', async (t) => {
  const target = await fixLandingFails(t);
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('fix landing error');
  expect(report.halt).toBe(undefined);
  expect(target.reverts.map((entry) => entry.shas)).toStrictEqual([['2']]);
  expect(target.comments.at(-1)!).toMatch(
    /needs help\n\nThe landing of the fix for the checks on main failed: git: merge failed\. The harness reverted the change on main\./,
  );
  expect((await target.state())?.landed).toBe(undefined);
});

test('a user who stops the run now while the fix for main lands gets the run stopped with no revert tried and the landed commits kept', async (t) => {
  const target = await harness(t, {
    baseChecks: ['fail'],
    fixerText: 'Done.\ncommit: fix: repair main',
  });
  const ports = target.context.ports;
  const startMerge = ports.startMerge;
  ports.startMerge = async (...args) => {
    if (target.landed.length > 0) {
      target.stopNow();
      throw new Error('The run stopped.');
    }
    return startMerge(...args);
  };
  const report = await target.run();
  expect(report.outcome).toBe('stopped');
  expect(target.reverts).toStrictEqual([]);
  expect((await target.state())?.landed).toStrictEqual(['2']);
});

test('a user whose landing of the fix for main fails with an error and whose revert fails gets the landed commits kept, the issue handed over and the run halted', async (t) => {
  const target = await fixLandingFails(t, { revertFails: true });
  const report = await target.run();
  expect(report.reason).toBe('fix landing error');
  expect(report.halt).toBe(true);
  expect(target.comments.at(-1)!).toMatch(
    /failed: git: merge failed\. The revert of the change on main failed, so the landed commits stay on main\./,
  );
  expect((await target.state())?.landed).toStrictEqual(['2']);
});

test('a user whose landing of the fix for main fails with an error and whose revert throws gets the original error handed over and the run halted', async (t) => {
  const target = await fixLandingFails(t);
  target.context.ports.revertOnBase = async () => {
    throw new Error('git: fetch failed');
  };
  const report = await target.run();
  expect(report.reason).toBe('fix landing error');
  expect(report.halt).toBe(true);
  expect(target.comments.at(-1)!).toMatch(
    /failed: git: merge failed\. The revert of the change on main failed: git: fetch failed\. The landed commits stay on main\./,
  );
  expect((await target.state())?.landed).toStrictEqual(['2']);
});

test('a user whose fixer for the failed checks on main fails with an error gets the change reverted, the issue handed over and the run goes on', async (t) => {
  const target = await harness(t, { baseChecks: ['fail'], fixerThrows: true });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('fixer error');
  expect(report.halt).toBe(undefined);
  expect(target.reverts.map((entry) => entry.shas)).toStrictEqual([['2']]);
  expect(target.comments.at(-1)!).toMatch(
    /needs help\n\nThe fixer for the failed checks on main failed: the fixer timed out\. The harness reverted the change on main\./,
  );
  expect((await target.state())?.landed).toBe(undefined);
  expect(target.closed).toStrictEqual([]);
});

test('a user whose fixer fails with an error in a later round on main gets every landed commit reverted and the run goes on', async (t) => {
  const target = await harness(t, {
    baseChecks: ['fail', 'fail'],
    fixerText: 'Done.\ncommit: fix: repair main',
  });
  const ports = target.context.ports;
  const runAgent = ports.runAgent;
  ports.runAgent = async (recorder, request) => {
    if (request.name === 'fixer' && target.landed.length > 1) {
      throw new Error('The fixer agent did not finish in 5 ms.');
    }
    return runAgent(recorder, request);
  };
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('fixer error');
  expect(report.halt).toBe(undefined);
  expect(target.reverts.map((entry) => entry.shas)).toStrictEqual([['2', '4']]);
  expect(target.comments.at(-1)!).toMatch(
    /failed: The fixer agent did not finish in 5 ms\. The harness reverted the change on main\./,
  );
  expect((await target.state())?.landed).toBe(undefined);
});

test('a user whose checks on main fail with no check fix left gets the change reverted and the issue handed over', async (t) => {
  const target = await harness(t, { config: { maxCiFixes: 0 }, baseChecks: ['fail'] });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('check budget');
  expect(report.halt).toBe(undefined);
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer']);
  expect(target.reverts.map((entry) => entry.shas)).toStrictEqual([['2']]);
});

test('a user whose fixes on main keep failing gets every landed commit reverted', async (t) => {
  const target = await harness(t, { config: { maxCiFixes: 1 }, baseChecks: ['fail', 'fail'] });
  const report = await target.run();
  expect(report.reason).toBe('check budget');
  expect(target.reverts.map((entry) => entry.shas)).toStrictEqual([['2', '4']]);
});

test('a user whose revert cannot be pushed gets the issue handed over with the landed commits kept', async (t) => {
  const target = await harness(t, {
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
    revertFails: true,
  });
  await target.run();
  expect(target.comments.at(-1)!).toMatch(/The revert of the change on main failed/);
  expect((await target.state())?.landed).toStrictEqual(['2']);
});

test('a user whose checks on main fail and whose read of the failed runs then fails gets the change reverted, the issue handed over and the run goes on', async (t) => {
  const target = await harness(t, { baseChecks: ['fail'] });
  target.context.ports.failedCiLogs = async () => {
    throw new Error('gh: API rate limit exceeded');
  };
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('logs error');
  expect(report.halt).toBe(undefined);
  expect(target.reverts.map((entry) => entry.shas)).toStrictEqual([['2']]);
  expect(target.comments.at(-1)!).toMatch(
    /needs help\n\nThe read of the failed checks on main failed: gh: API rate limit exceeded\. The harness reverted the change on main\./,
  );
  expect((await target.state())?.landed).toBe(undefined);
});

function checkReadFails(target: Awaited<ReturnType<typeof harness>>, when: () => boolean) {
  const ports = target.context.ports;
  const waitForCiChecks = ports.waitForCiChecks;
  ports.waitForCiChecks = async (...args) => {
    if (when()) {
      throw new Error('gh: API rate limit exceeded');
    }
    return waitForCiChecks(...args);
  };
}

test('a person who answers an issue halted because the read of the checks on main failed after a rerun gets the next run to wait for the checks of the kept commit and finish the issue', async (t) => {
  const first = await harness(t, { baseChecks: ['fail'] });
  checkReadFails(first, () => first.reruns.length > 0);
  expect((await first.run()).reason).toBe('checks error');
  expect((await first.state())?.landed).toStrictEqual(['2']);
  const root = first.context.repo.root;
  const answered = await harness(t, { root, issue: { ...ISSUE, labels: [] }, baseMoved: true });
  expect((await answered.run()).outcome).toBe('done');
  expect(answered.baseWaits).toStrictEqual(['2']);
  expect(answered.reverts).toStrictEqual([]);
});

async function expectRepairKept(target: Awaited<ReturnType<typeof harness>>, report: IssueReport) {
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('checks error');
  expect(report.halt).toBe(true);
  expect(target.context.halted).toBe(true);
  expect(target.reverts).toStrictEqual([]);
  expect(target.closed).toStrictEqual([]);
  expect(target.comments.at(-1)!).toMatch(
    /needs help\n\nThe read of the checks on main failed: gh: API rate limit exceeded\..*checks were not awaited\..*no run lands another change until this issue resumes/s,
  );
  expect(target.comments.at(-1)!).not.toMatch(/reverted/);
  const state = await target.state();
  expect(state?.landed).toStrictEqual(['2', '4']);
  expect(state?.halted).toBe(true);
}

const REPAIR: Plan = { baseChecks: ['fail'], fixerText: 'Done.\ncommit: fix: repair main' };

test('a user whose fix for main lands and whose read of the checks of the fix then fails gets every landed commit kept, the issue handed over and the run halted', async (t) => {
  const target = await harness(t, REPAIR);
  checkReadFails(target, () => target.landed.length > 1);
  await expectRepairKept(target, await target.run());
  expect(target.landed).toStrictEqual(['2', '4']);
});

test('a user who restarts after the fix for main lands and before its checks are read, and whose read of them then fails, gets every landed commit kept, the issue handed over and the run halted', async (t) => {
  const first = await harness(t, REPAIR);
  checkReadFails(first, () => {
    if (first.landed.length > 1) {
      first.stopNow();
    }
    return first.landed.length > 1;
  });
  expect((await first.run()).outcome).toBe('stopped');
  expect(first.landed).toStrictEqual(['2', '4']);
  const resumed = await harness(t, {
    root: first.context.repo.root,
    issue: { ...ISSUE, labels: [] },
    baseMoved: true,
  });
  checkReadFails(resumed, () => true);
  await expectRepairKept(resumed, await resumed.run());
  expect(resumed.landed).toStrictEqual([]);
});

test('a user whose checks on main fail with no check fix left and whose revert fails with an error gets the issue handed over and the run halted', async (t) => {
  const target = await harness(t, { config: { maxCiFixes: 0 }, baseChecks: ['fail'] });
  target.context.ports.revertOnBase = async () => {
    throw new Error('git: fetch failed');
  };
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('check budget');
  expect(report.halt).toBe(true);
  expect(target.comments.at(-1)!).toMatch(
    /needs help\n\nThe checks on main failed and the limit of 0 check fixes was reached\. The revert of the change on main failed: git: fetch failed\./,
  );
  expect((await target.state())?.landed).toStrictEqual(['2']);
});

test('a user whose checks on main do not finish in time gets the issue handed over and the run halted', async (t) => {
  const target = await harness(t, { baseChecks: ['timeout'] });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('main checks timeout');
  expect(report.halt).toBe(true);
});

test('a user whose checks on main are all cancelled before they finish gets the issue handed over, not closed, and the run halted', async (t) => {
  const target = await harness(t, { baseChecks: ['cancelled'] });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('main checks cancelled');
  expect(report.halt).toBe(true);
  expect(target.comments.at(-1)!).toMatch(
    /needs help\n\nThe checks on main were cancelled before they finished./,
  );
});

test('a user whose checks on main do not finish in time and whose hand-over fails gets the run halted with both reasons', async (t) => {
  const target = await harness(t, { baseChecks: ['timeout'] });
  commentFails(target, 'gh: could not resolve host');
  const report = await target.run();
  expect(report.outcome).toBe('error');
  expect(report.reason).toBe(
    'main checks timeout; the hand-over failed: gh: could not resolve host',
  );
  expect(report.halt).toBe(true);
});

test('a user whose checks on main fail with no check fix left and whose hand-over fails gets the issue ended in error with both reasons and the run goes on', async (t) => {
  const target = await harness(t, { config: { maxCiFixes: 0 }, baseChecks: ['fail'] });
  commentFails(target, 'gh: could not resolve host');
  const report = await target.run();
  expect(report.outcome).toBe('error');
  expect(report.reason).toBe('check budget; the hand-over failed: gh: could not resolve host');
  expect(report.halt).toBe(undefined);
  expect(target.reverts.map((entry) => entry.shas)).toStrictEqual([['2']]);
});

test('a user who asks to stop after the round while main is watched gets the watch finished first', async (t) => {
  const target = await harness(t, { pressDuring: 'reviewer' });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.baseWaits).toStrictEqual(['2']);
});

test('a user with several approved issues gets each landed only after the checks of the last one end', async (t) => {
  const target = await harness(t, { verdicts: [APPROVE, APPROVE] });
  const ports = target.context.ports;
  const order: string[] = [];
  const waitForCiChecks = ports.waitForCiChecks;
  ports.waitForCiChecks = async (...args) => {
    order.push(`wait ${args[1]}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
    order.push(`end ${args[1]}`);
    return waitForCiChecks(...args);
  };
  const pushToBase = ports.pushToBase;
  ports.pushToBase = async (...args) => {
    order.push('push');
    return pushToBase(...args);
  };
  const reports = await Promise.all([
    processIssue(target.context, ISSUE),
    processIssue(target.context, { ...ISSUE, number: 8 }),
  ]);
  expect(reports.map((report) => report.outcome)).toStrictEqual(['done', 'done']);
  expect(order.length).toBe(6);
  expect(order.map((entry) => entry.split(' ')[0])).toStrictEqual([
    'push',
    'wait',
    'end',
    'push',
    'wait',
    'end',
  ]);
});

test('a user with several issues gets the others implemented and reviewed while one waits to land', async (t) => {
  const target = await harness(t, { verdicts: [APPROVE, APPROVE] });
  const ports = target.context.ports;
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const waitForCiChecks = ports.waitForCiChecks;
  let first = true;
  ports.waitForCiChecks = async (...args) => {
    if (first) {
      first = false;
      waiting();
      await held;
    }
    return waitForCiChecks(...args);
  };
  let waiting: () => void = () => {};
  const landingWaits = new Promise<void>((resolve) => {
    waiting = resolve;
  });
  let reviewed: () => void = () => {};
  const otherReviewed = new Promise<void>((resolve) => {
    reviewed = resolve;
  });
  const runAgent = ports.runAgent;
  let reviews = 0;
  ports.runAgent = async (...args) => {
    const result = await runAgent(...args);
    if (args[1].name === 'reviewer') {
      reviews += 1;
      if (reviews === 2) {
        reviewed();
      }
    }
    return result;
  };
  const landing = processIssue(target.context, ISSUE);
  await landingWaits;
  const other = processIssue(target.context, { ...ISSUE, number: 8 });
  await otherReviewed;
  expect(roles(target)).toStrictEqual([
    'qa',
    'implementer',
    'reviewer',
    'qa',
    'implementer',
    'reviewer',
  ]);
  release();
  const reports = await Promise.all([landing, other]);
  expect(reports.map((report) => report.outcome)).toStrictEqual(['done', 'done']);
});

test('a user with concurrency 2 whose issue halts the run gets the other approved issue stopped before it lands, and kept blocked while the failed revert keeps the halt', async (t) => {
  const target = await harness(t, {
    verdicts: [APPROVE, APPROVE],
    config: { maxCiFixes: 0, maxReviewRounds: 1 },
    baseChecks: ['fail'],
    revertFails: true,
  });
  const ports = target.context.ports;
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let waiting: () => void = () => {};
  const landingWaits = new Promise<void>((resolve) => {
    waiting = resolve;
  });
  const waitForCiChecks = ports.waitForCiChecks;
  ports.waitForCiChecks = async (...args) => {
    waiting();
    await held;
    return waitForCiChecks(...args);
  };
  let reviewed: () => void = () => {};
  const otherReviewed = new Promise<void>((resolve) => {
    reviewed = resolve;
  });
  const runAgent = ports.runAgent;
  let reviews = 0;
  ports.runAgent = async (...args) => {
    const result = await runAgent(...args);
    if (args[1].name === 'reviewer') {
      reviews += 1;
      if (reviews === 2) {
        reviewed();
      }
    }
    return result;
  };
  const halting = processIssue(target.context, ISSUE);
  await landingWaits;
  const other = processIssue(target.context, { ...ISSUE, number: 8 });
  await otherReviewed;
  release();
  const [first, second] = await Promise.all([halting, other]);
  expect(first.halt).toBe(true);
  expect(second.outcome).toBe('stopped');
  expect(second.reason).toBe('run halted');
  expect(target.landed).toStrictEqual(['2']);
  expect(target.baseMerges).toBe(1);
  expect(await readState(target.context.repo, 8)).not.toBe(undefined);
  expect(target.labels.filter((entry) => entry.number === 8).at(-1)!.label).toBe(
    'status:in-review',
  );
  expect(
    target.events.some(
      (record) =>
        record['kind'] === 'issue.end' &&
        record['issue'] === 8 &&
        record['reason'] === 'run halted',
    ),
  ).toBeTruthy();
  target.context.halted = false;
  const blocked = await processIssue(target.context, { ...ISSUE, number: 8 });
  expect(blocked.outcome).toBe('stopped');
  expect(blocked.reason).toBe('base unchecked');
  expect(target.landed.length).toBe(1);
  const state7 = (await readState(target.context.repo, 7))!;
  expect(state7).toBeTruthy();
  delete state7.landed;
  delete state7.halted;
  await writeState(target.context.repo, state7);
  const resumed = await processIssue(target.context, { ...ISSUE, number: 8 });
  expect(resumed.outcome).toBe('done');
  expect(target.landed.length).toBe(2);
  expect(reviews).toBe(2);
});

test('a user whose change lands sees the local base at the landed commit while its checks are pending', async (t) => {
  const target = await harness(t);
  const basesAtWait: Array<string | undefined> = [];
  const waitForCiChecks = target.context.ports.waitForCiChecks;
  target.context.ports.waitForCiChecks = async (...args) => {
    basesAtWait.push(target.localBase);
    return waitForCiChecks(...args);
  };
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(basesAtWait).toStrictEqual(['2']);
  expect(target.localBase).toBe('2');
});

test('a user whose landed change is reverted sees the local base at the revert commit', async (t) => {
  const target = await harness(t, {
    baseChecks: ['fail'],
    fixerText: 'unrelated: the server does not mount the release',
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(target.localBase).toBe('3');
});

test('a user whose fetch fails after landing gets the issue done and a base.behind event', async (t) => {
  const target = await harness(t, { landedFetchFails: true });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.localBase).toBe(undefined);
  expect(target.context.recorder.summary().counts['base.behind']).toBe(1);
});

test('a user whose local base cannot fast-forward after landing gets the issue done and a base.behind event', async (t) => {
  const target = await harness(t, { landedBaseUpdated: false });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.localBase).toBe(undefined);
  expect(target.context.recorder.summary().counts['base.behind']).toBe(1);
});

async function resumeAfterRevert(
  t: Parameters<typeof harness>[0],
  saved: IssueState | undefined,
  labels: string[],
) {
  const target = await harness(t, {
    saved,
    issue: { ...ISSUE, labels },
  });
  const rolesAtPush: string[][] = [];
  const pushToBase = target.context.ports.pushToBase;
  target.context.ports.pushToBase = async (...args) => {
    rolesAtPush.push(roles(target));
    return pushToBase(...args);
  };
  const report = await target.run();
  return { report, rolesAtPush };
}

test('a user who stops a run now during the hand-over after a revert of main gets the reverted change reviewed by the next run before any new push', async (t) => {
  const first = await harness(t, {
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
    stopNowOnLabel: 'status:needs-human',
  });
  expect((await first.run()).outcome).toBe('stopped');
  expect(first.reverts.map((entry) => entry.shas)).toStrictEqual([['2']]);
  const { report, rolesAtPush } = await resumeAfterRevert(t, await first.state(), []);
  expect(report.outcome).toBe('done');
  expect(rolesAtPush.length > 0).toBeTruthy();
  expect(rolesAtPush[0]!.includes('reviewer')).toBeTruthy();
});

test('a user whose hand-over fails after a revert of main gets the reverted change reviewed by the next run before any new push', async (t) => {
  const first = await harness(t, {
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
  });
  commentFails(first, 'gh: could not resolve host');
  expect((await first.run()).outcome).toBe('error');
  const { report, rolesAtPush } = await resumeAfterRevert(t, await first.state(), [
    'status:in-review',
  ]);
  expect(report.outcome).toBe('done');
  expect(rolesAtPush.length > 0).toBeTruthy();
  expect(rolesAtPush[0]!.includes('reviewer')).toBeTruthy();
});

test('a user whose hand-over fails after a resumed stopped revert of main gets the reverted change reviewed by the next run before any new push', async (t) => {
  const first = await harness(t, {
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
    revertLandsAndStops: true,
  });
  expect((await first.run()).outcome).toBe('stopped');
  const saved = await first.state();
  const second = await harness(t, {
    saved,
    issue: { ...ISSUE, labels: [] },
    config: { maxCiFixes: 0 },
    baseChecks: ['fail'],
  });
  second.context.ports.isOnBase = async (_worktree, _base, _remote, sha) =>
    sha === saved?.reverting;
  commentFails(second, 'gh: could not resolve host');
  expect((await second.run()).outcome).toBe('error');
  expect(second.landed).toStrictEqual([]);
  const { report, rolesAtPush } = await resumeAfterRevert(t, await second.state(), [
    'status:in-review',
  ]);
  expect(report.outcome).toBe('done');
  expect(rolesAtPush.length > 0).toBeTruthy();
  expect(rolesAtPush[0]!.includes('reviewer')).toBeTruthy();
});
