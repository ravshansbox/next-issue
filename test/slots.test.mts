import { expect, test } from 'vitest';
import { setTimeout as delay } from 'node:timers/promises';
import { APPROVE, type Harness, harness, ISSUE, type Plan, runLoop } from './harness.mts';

const WAIT_MS = 1000;

const A = ISSUE;
const B = { ...ISSUE, number: 8, createdAt: '2026-01-02T00:00:00Z' };
const C = { ...ISSUE, number: 9, createdAt: '2026-01-03T00:00:00Z' };

type Watched = Harness & {
  order: string[];
  most: number;
  started: (role: string, issue: number) => Promise<void>;
};

async function watched(t: Parameters<typeof harness>[0], plan: Plan): Promise<Watched> {
  const target = (await harness(t, plan)) as Watched;
  const { ports } = target.context;
  target.order = [];
  target.most = 0;
  const waiters: Array<{ name: string; resolve: () => void }> = [];
  target.started = (role, issue) =>
    target.order.includes(`${role} #${issue}`)
      ? Promise.resolve()
      : Promise.race([
          new Promise<void>((resolve) => waiters.push({ name: `${role} #${issue}`, resolve })),
          delay(WAIT_MS),
        ]);
  let running = 0;
  const agentHeads = new Map<string, string>();
  const revision = ports.revision;
  ports.revision = async (worktree) => {
    const head = agentHeads.get(worktree);
    agentHeads.delete(worktree);
    return head ?? revision(worktree);
  };
  const runAgent = ports.runAgent;
  ports.runAgent = async (recorder, request) => {
    const issue = /# Issue #(\d+)/.exec(request.prompt)?.[1];
    const name = `${request.name} #${issue}`;
    running += 1;
    target.most = Math.max(target.most, running);
    target.order.push(name);
    for (const waiter of waiters.filter((entry) => entry.name === name)) {
      waiter.resolve();
    }
    try {
      const head = await revision(request.cwd);
      await delay(10);
      const result = await runAgent(recorder, request);
      agentHeads.set(request.cwd, head);
      return result;
    } finally {
      running -= 1;
    }
  };
  return target;
}

function holdChecks(target: Watched, until: () => Promise<void>): void {
  const { ports } = target.context;
  const waitForCiChecks = ports.waitForCiChecks;
  let waits = 0;
  ports.waitForCiChecks = async (...args) => {
    waits += 1;
    const wait = waits;
    target.order.push(`checks ${wait}`);
    if (wait === 1) {
      await until();
    }
    const checks = await waitForCiChecks(...args);
    target.order.push(`checks end ${wait}`);
    return checks;
  };
}

function holdIssueUntilLanded(target: Watched, issue: number): void {
  const { ports } = target.context;
  const pushToBase = ports.pushToBase;
  let landed = (): void => undefined;
  const firstLanding = new Promise<void>((resolve) => {
    landed = resolve;
  });
  ports.pushToBase = async (...args) => {
    const pushed = await pushToBase(...args);
    landed();
    return pushed;
  };
  const runAgent = ports.runAgent;
  ports.runAgent = async (recorder, request) => {
    if (request.prompt.includes(`# Issue #${issue}`)) {
      await firstLanding;
    }
    return runAgent(recorder, request);
  };
}

function assertBefore(order: string[], first: string, then: string): void {
  expect(
    order.includes(first) && order.includes(then),
    `${first} and ${then} in ${order.join(', ')}`,
  ).toBeTruthy();
  expect(
    order.indexOf(first) < order.indexOf(then),
    `${first} before ${then} in ${order.join(', ')}`,
  ).toBeTruthy();
}

test('a user with concurrency 1 whose approved issue waits for its checks gets the next issue claimed and its implementer run meanwhile', async (t) => {
  const target = await watched(t, { open: [A, B], verdicts: [APPROVE, APPROVE] });
  holdChecks(target, () => target.started('implementer', 8));
  const reports = await runLoop(target);
  expect(reports.map((report) => [report.issue, report.outcome])).toStrictEqual([
    [7, 'done'],
    [8, 'done'],
  ]);
  assertBefore(target.order, 'implementer #8', 'checks end 1');
});

test('a user with concurrency 1 whose second issue is approved while the checks of the first run gets that issue waiting to land and a third issue claimed', async (t) => {
  const target = await watched(t, {
    open: [A, B, C],
    verdicts: [APPROVE, APPROVE, APPROVE],
  });
  holdChecks(target, () => target.started('implementer', 9));
  const reports = await runLoop(target);
  expect(reports.map((report) => report.outcome)).toStrictEqual(['done', 'done', 'done']);
  assertBefore(target.order, 'reviewer #8', 'implementer #9');
  assertBefore(target.order, 'implementer #9', 'checks end 1');
  expect(target.landed.length).toBe(3);
});

test('a user with concurrency 1 whose landed issue needs the fixer after failed checks gets the fixer run before a new issue is claimed and never two agents at once', async (t) => {
  const target = await watched(t, {
    open: [A, B, C],
    verdicts: [APPROVE, APPROVE, APPROVE],
    baseChecks: ['fail'],
  });
  holdChecks(target, () => target.started('implementer', 8));
  const reports = await runLoop(target);
  expect(reports.map((report) => report.outcome)).toStrictEqual(['done', 'done', 'done']);
  assertBefore(target.order, 'implementer #8', 'fixer #7');
  assertBefore(target.order, 'fixer #7', 'implementer #9');
  expect(target.most).toBe(1);
});

test('a user with concurrency 1 whose revert of a landed issue fails gets the issue waiting to land held back from the unsettled base', async (t) => {
  const target = await watched(t, {
    open: [A, B],
    verdicts: [APPROVE, APPROVE],
    config: { maxCiFixes: 0, maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 1 },
    baseChecks: ['fail'],
    revertFails: true,
  });
  holdChecks(target, () => target.started('reviewer', 8));
  holdIssueUntilLanded(target, 8);
  const reports = await runLoop(target);
  const seven = reports.find((report) => report.issue === 7);
  const eight = reports.find((report) => report.issue === 8);
  expect(seven?.halt).toBe(undefined);
  expect(eight?.outcome).toBe('stopped');
  expect(eight?.reason).toBe('base unchecked');
  expect(target.landed).toStrictEqual(['2']);
});

test('a user with concurrency 1 whose second issue is blocked by the first gets the second issue claimed and done once the first is closed', async (t) => {
  const target = await watched(t, { open: [A, B], verdicts: [APPROVE, APPROVE] });
  const { ports } = target.context;
  ports.openBlockers = async (_repo, number) =>
    number === 8 && !target.closed.includes(7) ? ['#7'] : [];
  const reports = await runLoop(target);
  expect(
    reports
      .filter((report) => report.outcome !== 'skipped')
      .map((report) => [report.issue, report.outcome]),
  ).toStrictEqual([
    [7, 'done'],
    [8, 'done'],
  ]);
});

test('a user with concurrency 1 whose only issue needs the fixer after failed checks gets the open issues listed at the start, each time a slot frees and once the issue ends', async (t) => {
  const target = await watched(t, { open: [A], verdicts: [APPROVE], baseChecks: ['fail'] });
  const { ports } = target.context;
  const openIssues = ports.openIssues;
  let lists = 0;
  ports.openIssues = async (...args) => {
    lists += args[2].includes('status:todo') ? 1 : 0;
    return openIssues(...args);
  };
  const reports = await runLoop(target);
  expect(reports.map((report) => report.outcome)).toStrictEqual(['done']);
  expect(target.order.includes('fixer #7'), target.order.join(', ')).toBeTruthy();
  expect(lists).toBe(8);
});
