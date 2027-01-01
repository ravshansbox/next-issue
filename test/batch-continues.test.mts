import { expect, test, type TestContext } from 'vitest';
import { runIssues } from '../src/worker/loop.mts';
import { pendingIssueBatch } from '../src/worker/pending.mts';
import { processIssue } from '../src/worker/pipeline.mts';
import { type Watch, watchIssues } from '../src/worker/watch.mts';
import { type Harness, harness, ISSUE, type Plan } from './harness.mts';
import type { Issue } from '../src/shared/github.mts';
import type { IssueReport } from '../src/shared/summary.mts';

const UNRELATED = 'unrelated: the server does not mount the release';

const FAILED_REVERTS: Array<[string, (target: Harness) => void]> = [
  [
    'fails',
    (target) => {
      target.context.ports.revertOnBase = async () => 'failed';
    },
  ],
  [
    'cannot be confirmed',
    (target) => {
      target.context.ports.revertOnBase = async (_worktree, revert) => {
        await revert.pushing('9');
        throw new Error('git fetch: could not resolve host');
      };
    },
  ],
];

type Batch = Harness & { open: Issue[]; add: (number: number) => void };

async function batch(t: TestContext, numbers: number[], plan: Plan = {}): Promise<Batch> {
  const open: Issue[] = [];
  const add = (number: number): void =>
    void open.push({ ...ISSUE, number, createdAt: `2026-01-01T00:00:0${number - 7}Z` });
  numbers.forEach(add);
  const target = (await harness(t, {
    baseChecks: ['fail'],
    fixerText: UNRELATED,
    open,
    ...plan,
  })) as Batch;
  target.open = open;
  target.add = add;
  const { ports } = target.context;
  ports.openIssues = async () =>
    open
      .filter(
        (issue) =>
          !target.closed.includes(issue.number) && !issue.labels.includes('status:needs-human'),
      )
      .map((issue) => ({ ...issue }));
  const setLabel = ports.setLabel;
  ports.setLabel = async (repo, number, label, remove) => {
    await setLabel(repo, number, label, remove);
    const issue = open.find((entry) => entry.number === number);
    if (issue !== undefined && label === 'status:needs-human') {
      issue.labels = [label];
    }
  };
  return target;
}

function loopOf(target: Batch, concurrency: number) {
  const { context } = target;
  return {
    issues: (running?: ReadonlySet<number>) => pendingIssueBatch(context, running),
    process: (issue: Issue, slot?: Parameters<typeof processIssue>[2]) =>
      processIssue(context, issue, slot),
    stop: () => false,
    concurrency,
  };
}

function watchOf(target: Batch, betweenPasses: () => void): Watch {
  let waits = 0;
  return {
    ...loopOf(target, 1),
    wait: async () => {
      waits += 1;
      if (waits > 1) {
        return false;
      }
      betweenPasses();
      return true;
    },
    passEnd: async () => undefined,
    unreadable: () => undefined,
    unavailable: () => undefined,
    agentCalls: () => 0,
  };
}

function outcomes(reports: IssueReport[]): Array<[number, string, string | undefined]> {
  return reports
    .filter((report) => report.outcome !== 'skipped')
    .map((report): [number, string, string | undefined] => [
      report.issue,
      report.outcome,
      report.reason,
    ])
    .sort(([left], [right]) => left - right);
}

function holdUntilRevertOfFirst(target: Batch, held: number): void {
  const { ports } = target.context;
  let handedOver = (): void => undefined;
  const firstHandedOver = new Promise<void>((resolve) => {
    handedOver = resolve;
  });
  const commentOnIssue = ports.commentOnIssue;
  ports.commentOnIssue = async (repo, number, body) => {
    await commentOnIssue(repo, number, body);
    if (number === 7 && body.includes('needs help')) {
      handedOver();
    }
  };
  const runAgent = ports.runAgent;
  ports.runAgent = async (recorder, request) => {
    if (request.prompt.includes(`# Issue #${held}`)) {
      await firstHandedOver;
    }
    return runAgent(recorder, request);
  };
}

for (const [concurrency, progress] of [
  [1, 'waiting in the queue'],
  [2, 'being implemented'],
] as const) {
  test(`a user whose first issue fails main checks for an unrelated reason and is reverted gets the issue ${progress} landed in the same run`, async (t) => {
    const target = await batch(t, [7, 8]);
    if (concurrency > 1) {
      holdUntilRevertOfFirst(target, 8);
    }
    const result = await runIssues(loopOf(target, concurrency));
    expect(outcomes(result.reports)).toStrictEqual([
      [7, 'needs-human', 'unrelated failure'],
      [8, 'done', undefined],
    ]);
    expect(result.stoppedAt).toBe(undefined);
    expect(target.reverts.map((entry) => entry.shas)).toStrictEqual([['2']]);
    expect(target.closed).toStrictEqual([8]);
  }, 10_000);
}

test('a user who watches gets the next pass to land a new issue after an unrelated failure on main was reverted', async (t) => {
  const target = await batch(t, [7]);
  const result = await watchIssues(watchOf(target, () => target.add(9)));
  expect(outcomes(result.reports)).toStrictEqual([
    [7, 'needs-human', 'unrelated failure'],
    [9, 'done', undefined],
  ]);
  expect(result.stoppedAt).toBe(undefined);
}, 10_000);

for (const [name, breakRevert] of FAILED_REVERTS) {
  test(`a user whose revert of a failed change ${name} gets the later issues implemented and reviewed but held back from the unsettled base`, async (t) => {
    const target = await batch(t, [7, 8, 9]);
    breakRevert(target);
    const result = await runIssues(loopOf(target, 1));
    expect(outcomes(result.reports)).toStrictEqual([
      [7, 'needs-human', 'unrelated failure'],
      [8, 'stopped', 'base unchecked'],
      [9, 'stopped', 'base unchecked'],
    ]);
    expect(result.stoppedAt).toBe(undefined);
    expect(target.prompts.filter((entry) => entry.role === 'reviewer').length).toBe(3);
    expect(target.landed).toStrictEqual(['2']);
    expect((await target.state())?.halted).toBe(true);
  }, 10_000);
}

test('a person who answers the issue whose revert failed gets the held issue landed by a later pass of the same watch', async (t) => {
  const target = await batch(t, [7, 8], { revertFails: true, baseMoved: true });
  const result = await watchIssues(
    watchOf(target, () => {
      target.open[0]!.labels = [];
    }),
  );
  expect(target.closed).toStrictEqual([7, 8]);
  expect(result.stoppedAt).toBe(undefined);
}, 10_000);

test('a person who answers the issue whose revert failed while the batch still runs gets the held issue landed without a restart', async (t) => {
  const target = await batch(t, [7, 8, 9], { revertFails: true, baseMoved: true });
  const { ports } = target.context;
  const runAgent = ports.runAgent;
  ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer' && request.prompt.includes('# Issue #9')) {
      target.open[0]!.labels = [];
    }
    return runAgent(recorder, request);
  };
  holdUntilRevertOfFirst(target, 9);
  await runIssues(loopOf(target, 1));
  expect([...target.closed].sort()).toStrictEqual([7, 8, 9]);
}, 10_000);

function linkBlocker(target: Batch): void {
  target.open[0]!.labels = [];
  const { openBlockers } = target.context.ports;
  target.context.ports.openBlockers = async (repo, number) =>
    number === 7 ? ['#99'] : openBlockers(repo, number);
}

for (const [name, act, closed] of [
  [
    'answers',
    (target: Batch) => {
      target.open[0]!.labels = [];
    },
    [7, 8, 9],
  ],
  [
    'links an open blocker to',
    (target: Batch) => {
      linkBlocker(target);
    },
    [8, 9],
  ],
] as const) {
  test(`a person who ${name} the issue whose revert failed as soon as its hand-over is posted gets every held issue landed without a restart`, async (t) => {
    const target = await batch(t, [7, 8, 9], { revertFails: true, baseMoved: true });
    const { ports } = target.context;
    const commentOnIssue = ports.commentOnIssue;
    let acted = false;
    ports.commentOnIssue = async (repo, number, body) => {
      await commentOnIssue(repo, number, body);
      if (!acted && number === 7 && body.includes('needs help')) {
        acted = true;
        act(target);
      }
    };
    await runIssues(loopOf(target, 1));
    expect([...target.closed].sort()).toStrictEqual(closed);
  }, 10_000);
}

for (const [name, giveUp] of [
  [
    'links an open blocker to the issue whose revert failed',
    (target: Batch) => {
      linkBlocker(target);
    },
  ],
  [
    'deletes the issue whose revert failed',
    (target: Batch) => {
      const viewIssue = target.context.ports.viewIssue;
      target.context.ports.viewIssue = async (repo, number) => {
        if (number !== 7) {
          return viewIssue(repo, number);
        }
        throw new Error('gh issue view 7 failed with code 1: HTTP 404');
      };
      target.open.shift();
    },
  ],
] as const) {
  test(`a person who ${name} while the batch still runs gets every held issue landed without a restart`, async (t) => {
    const target = await batch(t, [7, 8, 9], { revertFails: true, baseMoved: true });
    const { ports } = target.context;
    const runAgent = ports.runAgent;
    ports.runAgent = async (recorder, request) => {
      if (request.name === 'implementer' && request.prompt.includes('# Issue #9')) {
        giveUp(target);
      }
      return runAgent(recorder, request);
    };
    holdUntilRevertOfFirst(target, 9);
    await runIssues(loopOf(target, 1));
    expect([...target.closed].sort()).toStrictEqual([8, 9]);
  }, 10_000);
}
