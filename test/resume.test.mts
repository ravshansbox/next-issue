import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import type { CheckState } from '../src/worker/check-poll.mts';
import { stateDir } from '../src/shared/state.mts';
import { changes, type Harness, harness, ISSUE, type Plan, roles, SAVED } from './harness.mts';
import { tempDir } from './temp-dir.mts';

const IN_PROGRESS = { ...ISSUE, labels: ['status:in-progress'] };
const IN_REVIEW = { ...ISSUE, labels: ['status:in-review'] };
const HANDED_OVER = { ...SAVED, handedOver: true };

test('a user who resumes a run that died while the checks of a landed change ran gets the wait carried on without a second landing', async (t) => {
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: { ...SAVED, landed: ['0'] },
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.landed).toStrictEqual([]);
  expect(roles(target)).toStrictEqual([]);
  expect(target.baseWaits).toStrictEqual(['0']);
  expect(target.closed).toStrictEqual([7]);
  expect(await target.state()).toBe(undefined);
});

test('a user who resumes a handed-over issue whose landed change timed out after the base moved gets the wait carried on without a revert', async (t) => {
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: { ...HANDED_OVER, landed: ['-1'] },
    baseMoved: true,
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(report.reason).not.toBe('empty change');
  expect(target.reverts).toStrictEqual([]);
  expect(target.landed).toStrictEqual([]);
  expect(target.baseWaits).toStrictEqual(['-1']);
  expect(target.closed).toStrictEqual([7]);
});

test('a user who resumes a run whose saved push never reached the base gets a review round and no wait for the checks of that commit', async (t) => {
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: { ...SAVED, pushing: '9' },
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual(['reviewer']);
  expect(target.baseWaits).toStrictEqual(['1']);
});

test('a user who resumes a landed change whose checks on main fail gets the fix landed', async (t) => {
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: { ...SAVED, ciFixes: 0, landed: ['0'] },
    baseChecks: ['fail', 'pass'],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.baseWaits).toStrictEqual(['0', '2']);
  expect(roles(target)).toStrictEqual(['fixer']);
  expect(target.landed).toStrictEqual(['2']);
});

test('a user who resumes a landed change whose failed jobs were already rerun gets the fixer without a second rerun', async (t) => {
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: { ...SAVED, ciFixes: 0, landed: ['0'] },
    rerunDone: ['0'],
    baseChecks: ['fail', 'pass'],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.reruns).toStrictEqual([]);
  expect(roles(target)).toStrictEqual(['fixer']);
});

test('a user who resumes a run that died after the fix of main was committed gets the fix landed without another check fix', async (t) => {
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: { ...SAVED, ciFixes: 1, landed: ['-1'] },
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(report.ciFixes).toBe(1);
  expect(roles(target)).toStrictEqual([]);
  expect(target.landed).toStrictEqual(['1']);
});

test('a user who resumes a run that died after the fix of main was committed gets the change reverted and the run goes on when the fix cannot be pushed', async (t) => {
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: { ...SAVED, ciFixes: 1, landed: ['-1'] },
    pushRejects: 3,
  });
  const report = await target.run();
  expect(report.reason).toBe('push failed');
  expect(report.halt).toBe(undefined);
  expect(target.reverts.map((entry) => entry.shas)).toStrictEqual([['-1']]);
  expect(target.comments.at(-1)!).toMatch(
    /failed 3 times\. The last error of git:\n\n```\n.+\n```\n The harness reverted the change on main\./,
  );
});

test('a person who adds a commit to a handed-over issue whose landed change passes its checks gets those checks read first and the commit landed without a revert', async (t) => {
  const target = await harness(t, {
    issue: { ...ISSUE, labels: [] },
    saved: { ...HANDED_OVER, halted: true, landed: ['-1'] },
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.reverts).toStrictEqual([]);
  expect(roles(target)).toStrictEqual([]);
  expect(target.landed).toStrictEqual(['1']);
  expect(target.baseWaits).toStrictEqual(['-1', '1']);
  expect(target.closed).toStrictEqual([7]);
});

test('a person who adds a commit to a handed-over issue whose landed change passes its checks gets only their own commit reverted when its checks keep failing', async (t) => {
  const target = await harness(t, {
    issue: { ...ISSUE, labels: [] },
    saved: { ...HANDED_OVER, halted: true, landed: ['-1'] },
    baseChecks: ['pass', ...Array<CheckState>(20).fill('fail')],
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(target.reverts.length).toBe(1);
  expect(target.reverts[0]?.shas.includes('-1')).toBe(false);
  expect(target.reverts[0]?.shas[0]).toBe('1');
});

test('a person who adds a commit to a handed-over issue whose landed change fails its checks gets the fixer run on that commit and the fix landed', async (t) => {
  const target = await harness(t, {
    issue: { ...ISSUE, labels: [] },
    saved: { ...HANDED_OVER, halted: true, landed: ['-1'] },
    baseChecks: ['fail', 'pass'],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.reverts).toStrictEqual([]);
  expect(roles(target)).toStrictEqual(['fixer']);
  expect(target.baseWaits[0]).toBe('-1');
  expect(target.landed.length).toBe(1);
});

type Interrupt = (target: Harness) => void;

function stopDuring(target: Harness, port: 'runSetup' | 'startMerge' | 'waitForCiChecks'): void {
  target.context.ports[port] = async () => {
    target.stopNow();
    throw new Error('The run stopped.');
  };
}

const duringSetup: Interrupt = (target) => stopDuring(target, 'runSetup');
const duringCheckWait: Interrupt = (target) => stopDuring(target, 'waitForCiChecks');

async function stoppedRetry(
  t: Parameters<typeof harness>[0],
  interrupts: Interrupt[],
): Promise<Plan> {
  const root = await tempDir();
  let plan: Plan = {
    root,
    issue: { ...ISSUE, labels: [] },
    saved: { ...HANDED_OVER, halted: true, landed: ['-1'] },
  };
  for (const interrupt of interrupts) {
    const target = await harness(t, plan);
    interrupt(target);
    expect((await target.run()).outcome).toBe('stopped');
    plan = {
      root,
      issue: IN_REVIEW,
      saved: (await target.state())!,
      head: Number(target.head()),
    };
  }
  return plan;
}

const STOPS: Array<[string, Interrupt[]]> = [
  ['during setup', [duringSetup]],
  ['while the landed checks are awaited', [duringCheckWait]],
  ['twice during setup', [duringSetup, duringSetup]],
  ['during setup and again while the landed checks are awaited', [duringSetup, duringCheckWait]],
];

test.for(STOPS)(
  'a person who resumes a retry with their own commit that was stopped %s gets the landed checks read first and their commit landed',
  async ([, interrupts], t) => {
    const target = await harness(t, await stoppedRetry(t, interrupts));
    const report = await target.run();
    expect(report.outcome).toBe('done');
    expect(target.baseWaits).toStrictEqual(['-1', '1']);
    expect(target.landed).toStrictEqual(['1']);
    expect(target.reverts).toStrictEqual([]);
    expect(roles(target)).toStrictEqual([]);
    expect(target.closed).toStrictEqual([7]);
  },
);

test.for(STOPS)(
  'a person who resumes a retry that was stopped %s gets only their own commit reverted when its checks keep failing',
  async ([, interrupts], t) => {
    const target = await harness(t, {
      ...(await stoppedRetry(t, interrupts)),
      baseChecks: ['pass', ...Array<CheckState>(20).fill('fail')],
    });
    const report = await target.run();
    expect(report.outcome).toBe('needs-human');
    expect(target.baseWaits[0]).toBe('-1');
    expect(target.reverts.map((entry) => entry.shas[0])).toStrictEqual(['1']);
    expect(target.reverts[0]?.shas).not.toContain('-1');
  },
);

test.for(STOPS)(
  'a person who resumes a retry that was stopped %s gets the fixer run on their commit when the landed checks fail',
  async ([, interrupts], t) => {
    const target = await harness(t, {
      ...(await stoppedRetry(t, interrupts)),
      baseChecks: ['fail', 'pass'],
    });
    const report = await target.run();
    expect(report.outcome).toBe('done');
    expect(target.baseWaits[0]).toBe('-1');
    expect(roles(target)).toStrictEqual(['fixer']);
    expect(target.landed).toStrictEqual(['2']);
    expect(target.reverts).toStrictEqual([]);
  },
);

test('a user who resumes a retry that was stopped after the fixer committed a repair gets the repair landed first', async (t) => {
  const plan = await stoppedRetry(t, [duringSetup]);
  const first = await harness(t, { ...plan, baseChecks: ['fail'] });
  const startMerge = first.context.ports.startMerge;
  first.context.ports.startMerge = async (...parameters) => {
    if (!roles(first).includes('fixer')) {
      return startMerge(...parameters);
    }
    first.stopNow();
    throw new Error('The run stopped.');
  };
  expect((await first.run()).outcome).toBe('stopped');
  expect(first.landed).toStrictEqual([]);

  const target = await harness(t, {
    ...plan,
    saved: (await first.state())!,
    head: Number(first.head()),
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual([]);
  expect(target.landed).toStrictEqual(['2']);
  expect(target.baseWaits).toStrictEqual(['2']);
});

test('a user who takes the needs-human label off a handed-over approved change gets it reviewed again', async (t) => {
  const target = await harness(t, {
    issue: { ...ISSUE, labels: [] },
    saved: { ...HANDED_OVER, phase: 'approved' },
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(report.reviewRounds).toBe(1);
  expect(roles(target)).toStrictEqual(['reviewer']);
});

test('a user who takes the needs-human label off a handed-over issue gets the budgets put back', async (t) => {
  const target = await harness(t, {
    issue: { ...ISSUE, labels: [] },
    saved: HANDED_OVER,
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(report.ciFixes).toBe(0);
  expect(report.reviewRounds).toBe(1);
  expect(roles(target)).toStrictEqual(['reviewer']);
});

test('a user who resumes a handed-over issue and stops the run gets the state saved without the mark', async (t) => {
  const target = await harness(t, {
    issue: { ...ISSUE, labels: [] },
    saved: HANDED_OVER,
    pressDuring: 'reviewer',
    verdicts: [changes('Rename it.')],
  });
  const report = await target.run();
  expect(report.outcome).toBe('stopped');
  const state = await target.state();
  expect(state?.handedOver).toBe(undefined);
  expect(state?.ciFixes).toBe(0);
});

test('a user who resumes a handed-over issue that is handed over again gets the mark back', async (t) => {
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: HANDED_OVER,
    pushRejects: 3,
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  const state = await target.state();
  expect(state?.handedOver).toBe(true);
  expect(state?.ciFixes).toBe(0);
});

test('the run does not claim a handed-over issue that still has the needs-human label', async (t) => {
  const target = await harness(t, {
    issue: { ...ISSUE, labels: ['status:needs-human'] },
    saved: HANDED_OVER,
  });
  const report = await target.run();
  expect(report.outcome).toBe('skipped');
  expect(target.labels).toStrictEqual([]);
  expect(await target.state()).toStrictEqual(HANDED_OVER);
});

const NEEDS_HUMAN = { ...ISSUE, labels: ['status:needs-human'] };

const HAND_OVER_NOTE = {
  author: 'bot',
  body: '### next-issue · Hand-over: needs help\n\nNo fix commit.',
};

test('a person with write access who answers a handed-over issue gets the issue claimed again and the needs-human label removed', async (t) => {
  const target = await harness(t, {
    issue: NEEDS_HUMAN,
    saved: HANDED_OVER,
    thread: [HAND_OVER_NOTE, { author: 'owner', body: 'Ready, take it.' }],
    writers: ['owner', 'bot'],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual(['reviewer']);
  expect(target.labels[0]).toStrictEqual({ number: 7, label: 'status:in-progress' });
  expect(target.removable[0]!.includes('status:needs-human')).toBeTruthy();
});

test('a writer whose answered hand-over is stopped while the claim moves its label gets the next run to claim the issue and pass the answer on', async (t) => {
  const thread = [HAND_OVER_NOTE, { author: 'owner', body: 'Ready, take it.' }];
  const plan = { issue: NEEDS_HUMAN, thread, writers: ['owner', 'bot'] };
  const first = await harness(t, {
    ...plan,
    saved: { ...HANDED_OVER, phase: 'claimed' },
    stopNowOnLabel: 'status:in-progress',
  });
  expect((await first.run()).outcome).toBe('stopped');
  const target = await harness(t, { ...plan, saved: await first.state() });
  const report = await target.run();
  expect(report.outcome).not.toBe('skipped');
  expect(target.labels[0]?.label).toStrictEqual('status:in-progress');
  const implementer = target.prompts.find((entry) => entry.role === 'implementer')!.prompt;
  expect(implementer).toMatch(/@owner: Ready, take it\./);
});

test('a writer whose answered hand-over is claimed sees the saved state drop the hand-over mark', async (t) => {
  const target = await harness(t, {
    issue: NEEDS_HUMAN,
    saved: HANDED_OVER,
    thread: [HAND_OVER_NOTE, { author: 'owner', body: 'Ready, take it.' }],
    writers: ['owner', 'bot'],
    stopNowOnLabel: 'status:in-review',
  });
  expect((await target.run()).outcome).toBe('stopped');
  const state = await target.state();
  expect(state?.handedOver).toBe(undefined);
  expect(state?.pendingHandOver).toBe(undefined);
});

test('a person with write access who answers a handed-over issue whose needs-human label is in another case gets the issue claimed again', async (t) => {
  const target = await harness(t, {
    issue: { ...ISSUE, labels: ['Status:Needs-Human'] },
    saved: HANDED_OVER,
    thread: [HAND_OVER_NOTE, { author: 'owner', body: 'Ready, take it.' }],
    writers: ['owner', 'bot'],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual(['reviewer']);
});

test('a handed-over issue whose only later comments come from the harness or a user without write access is not claimed', async (t) => {
  const target = await harness(t, {
    issue: NEEDS_HUMAN,
    saved: HANDED_OVER,
    thread: [
      HAND_OVER_NOTE,
      { author: 'bot', body: '### next-issue · Review: approved' },
      { author: 'bot', body: '### next-issue · Fixer: no change\n\nNothing to do.' },
      { author: 'stranger', body: 'Ready, take it.' },
    ],
    writers: ['bot'],
  });
  const report = await target.run();
  expect(report.outcome).toBe('skipped');
  expect(target.labels).toStrictEqual([]);
  expect(roles(target)).toStrictEqual([]);
});

test('a person who adds the needs-human label to a stopped issue whose earlier hand-over was answered keeps the issue waiting with the label on', async (t) => {
  const target = await harness(t, {
    issue: NEEDS_HUMAN,
    saved: SAVED,
    thread: [
      HAND_OVER_NOTE,
      { author: 'owner', body: 'Ready, take it.' },
      { author: 'owner', body: 'Holding this one.' },
    ],
    writers: ['owner', 'bot'],
  });
  const report = await target.run();
  expect(report.outcome).toBe('skipped');
  expect(target.labels).toStrictEqual([]);
  expect(target.removable).toStrictEqual([]);
  expect(roles(target)).toStrictEqual([]);
  expect(await target.state()).toStrictEqual(SAVED);
});

test('a run that finds a corrupt state file reports an error that names the file and starts no agent', async (t) => {
  const target = await harness(t, {
    issue: { ...ISSUE, labels: ['status:todo', 'status:in-progress'] },
  });
  const folder = stateDir(target.context.repo.root);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, '7.json'), '{ "issue": 7');
  const report = await target.run();
  expect(report.outcome).toBe('error');
  expect(report.reason!).toMatch(/7\.json is not valid JSON/);
  expect(roles(target)).toStrictEqual([]);
});

test('a run that finds a state file of the wrong shape reports an error that names the file and starts no agent', async (t) => {
  const target = await harness(t, {
    issue: { ...ISSUE, labels: ['status:todo', 'status:in-progress'] },
  });
  const folder = stateDir(target.context.repo.root);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, '7.json'), '{}');
  const report = await target.run();
  expect(report.outcome).toBe('error');
  expect(report.reason!).toMatch(/7\.json does not hold a valid state/);
  expect(roles(target)).toStrictEqual([]);
});

test('a user who resumes an implemented issue gets the change landed with the saved subject', async (t) => {
  const target = await harness(t, {
    issue: IN_PROGRESS,
    saved: { ...SAVED, phase: 'implemented', title: 'feat: add the saved flag' },
  });
  await target.run();
  expect(target.messages.at(-1)!).toMatch(/^feat: add the saved flag \(#7\)$/);
});

test('a user who resumes from a state file without a title gets the change landed with a conventional subject', async (t) => {
  const target = await harness(t, {
    issue: IN_PROGRESS,
    saved: { ...SAVED, phase: 'implemented' },
  });
  await target.run();
  expect(target.messages.at(-1)!).toMatch(/^fix: Add a flag \(#7\)$/);
});

test('the run carries on from a saved state and does not implement again', async (t) => {
  const target = await harness(t, {
    issue: IN_PROGRESS,
    saved: {
      issue: 7,
      phase: 'review',
      branch: 'issue-7',
      ciFixes: 2,
      reviewRounds: 1,
      reviewLog: [{ round: 1, findings: '- old' }],
    },
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(report.ciFixes).toBe(2);
  expect(report.reviewRounds).toBe(2);
  expect(roles(target)).toStrictEqual(['reviewer']);
  expect(target.branches).toStrictEqual(['issue-7']);
  expect(target.starts).toStrictEqual([false]);
});
