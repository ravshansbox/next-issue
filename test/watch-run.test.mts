import { setTimeout as delay } from 'node:timers/promises';
import { expect, test, type TestContext } from 'vitest';
import { AccountError } from '../src/worker/agents.mts';
import { type Args, parseArgs } from '../src/shared/args.mts';
import { message } from '../src/shared/errors.mts';
import type { Issue } from '../src/shared/github.mts';
import { type Switch, onOff } from '../src/worker/switch.mts';
import type { LoopResult } from '../src/worker/loop.mts';
import { statusText } from '../src/cli/switch-run.mts';
import { applyEvent, startProgress } from '../src/worker/progress.mts';
import { type RunControls, watchRun } from '../src/worker/run.mts';
import { until } from './helpers.mts';
import { type Harness, harness, ISSUE, type Plan, roles } from './harness.mts';
import { connect, fakeRuns, worker } from './worker-harness.mts';

type Running = {
  target: Harness;
  hunts: () => number;
  runs: () => number;
  passes: () => number;
  sleeps: number[];
  ended: () => boolean;
  elapse: () => void;
  end: () => Promise<LoopResult>;
};

type Options = {
  hunting?: Switch;
  watching?: Switch;
  issues?: () => Promise<Issue[]>;
  plan?: Plan;
  controls?: Partial<RunControls>;
};

async function startWatch(t: TestContext, args: Args, options: Options = {}): Promise<Running> {
  const target = await harness(t, options.plan);
  let stopped = false;
  let passes = 0;
  let runs = 0;
  const sleeps: number[] = [];
  let wake = (): void => undefined;
  let elapse = (): void => undefined;
  const result = watchRun(
    args,
    {
      issues: async () => {
        passes += 1;
        return (await options.issues?.()) ?? [];
      },
      process: () => {
        runs += 1;
        return target.run();
      },
      stop: () => stopped,
    },
    target.context,
    {
      interrupts: {
        afterIssue: () => stopped,
        afterRound: () => false,
        sleep: (ms, woken) =>
          new Promise((resolve) => {
            sleeps.push(ms / 60_000);
            wake = () => resolve(false);
            elapse = () => resolve(true);
            if (woken?.aborted === true) {
              resolve(false);
            }
            woken?.addEventListener('abort', () => resolve(false), { once: true });
          }),
      },
      hunting: options.hunting,
      watching: options.watching ?? onOff(args.watch),
      ...options.controls,
    },
    async () => undefined,
  );
  let ended = false;
  void result.finally(() => {
    ended = true;
  });
  const end = (): Promise<LoopResult> => {
    stopped = true;
    wake();
    return result;
  };
  t.onTestFinished(async () => {
    await end();
  });
  return {
    target,
    hunts: () => roles(target).filter((role) => role === 'hunter').length,
    runs: () => runs,
    passes: () => passes,
    sleeps,
    ended: () => ended,
    elapse: () => elapse(),
    end,
  };
}

test('a worker client who turns hunting on for a run started with --watch alone sees that run hunt with its own hunter', async (t) => {
  const hunting = onOff(false);
  const run = await startWatch(t, parseArgs(['start', '--watch', 'on']), { hunting });
  await delay(50);
  expect(run.hunts()).toBe(0);
  hunting.set(true);
  await until(() => run.hunts() === 1, 'the first hunt');
  await run.end();
});

test('a worker client who turns hunting off for a run started with --hunt sees that run start no new hunt', async (t) => {
  const hunting = onOff(true);
  const run = await startWatch(t, parseArgs(['start', '--hunt', 'on']), { hunting });
  hunting.set(false);
  await delay(50);
  expect(run.hunts()).toBe(0);
  await run.end();
});

test('a worker client who turns hunting off and on after a hunt that filed nothing sees that run skip the next hunt on the unchanged base', async (t) => {
  const hunting = onOff(true);
  const run = await startWatch(t, parseArgs(['start', '--hunt', 'on']), { hunting });
  const logged = (kind: string): boolean =>
    run.target.events.some((record) => record.kind === kind);
  await until(() => logged('hunt.wait'), 'the wait after the first hunt');
  hunting.set(false);
  hunting.set(true);
  await until(() => logged('hunt.skip'), 'the skipped hunt');
  expect(run.hunts()).toBe(1);
  await run.end();
});

test('a user who watches with hunting on sees a hunt while a dependency chain is blocked and no hunt once it can move', async (t) => {
  const open = [
    { ...ISSUE, number: 7 },
    { ...ISSUE, number: 8 },
    { ...ISSUE, number: 9, labels: ['status:todo', 'status:needs-human'] },
  ];
  const hunting = onOff(false);
  const run = await startWatch(t, parseArgs(['start', '--hunt', 'on']), {
    hunting,
    plan: { open },
  });
  const blockers: Record<number, string[]> = { 7: ['#8'], 8: ['#9'] };
  run.target.context.ports.openBlockers = async (_repo, number) => blockers[number] ?? [];
  const waits = (): number =>
    run.target.events.filter((record) => record.kind === 'hunt.wait').length;

  hunting.set(true);
  await until(() => waits() === 1, 'the hunt wait with the blocked chain');
  expect(run.hunts()).toBe(1);

  open[2]!.labels = ['status:todo'];
  hunting.set(false);
  hunting.set(true);
  await until(() => waits() === 2, 'the hunt wait with the movable chain');
  expect(run.hunts()).toBe(1);
  expect(!run.target.events.some((record) => record.kind === 'hunt.skip')).toBeTruthy();
  await run.end();
});

test('a user who enables hunting with a full ready queue sees no hunt when issueLimit is below huntCap', async (t) => {
  const open = [7, 8, 9, 10].map((number) => ({ ...ISSUE, number }));
  const hunting = onOff(false);
  const run = await startWatch(t, parseArgs(['start', '--watch', 'on']), {
    hunting,
    plan: { config: { issueLimit: 2, huntCap: 3 } },
  });
  run.target.context.ports.openIssues = async (_repo, limit, _labels, _without, _every, blocked) =>
    blocked ? [] : open.slice(0, limit);
  const waits = (): number =>
    run.target.events.filter((record) => record.kind === 'hunt.wait').length;

  hunting.set(true);
  await until(() => waits() === 1, 'the hunt wait with the full ready queue');
  expect(run.hunts()).toBe(0);

  open.splice(2);
  hunting.set(false);
  hunting.set(true);
  await until(() => waits() === 2, 'the hunt wait with room in the ready queue');
  expect(run.hunts()).toBe(1);
  await run.end();
});

test('a user who runs with --hunt and no worker switch sees the run hunt', async (t) => {
  const run = await startWatch(t, parseArgs(['start', '--hunt', 'on']));
  await until(() => run.hunts() === 1, 'the first hunt');
  await run.end();
});

test('a user who runs with --watch alone and no worker switch sees the run never hunt', async (t) => {
  const run = await startWatch(t, parseArgs(['start', '--watch', 'on']));
  await delay(50);
  expect(run.hunts()).toBe(0);
  await run.end();
});

test('a person who takes the label off an issue that a watch handed over after an error sees a later pass of the same watch try it again', async (t) => {
  const run = await startWatch(t, parseArgs(['start', '--watch', 'on']), {
    plan: { fail: 'runAgent' },
    issues: async () => [ISSUE],
  });
  await until(() => run.sleeps.length === 1, 'the first wait');
  expect(run.runs()).toBe(1);
  run.elapse();
  await until(() => run.sleeps.length === 2, 'the second wait');
  expect(run.runs()).toBe(2);
  await run.end();
});

test('a user whose watch fails on an issue before the claim sees no later pass of the same watch try it again', async (t) => {
  const run = await startWatch(t, parseArgs(['start', '--watch', 'on']), {
    plan: { fail: 'openBlockers' },
    issues: async () => [ISSUE],
  });
  await until(() => run.sleeps.length === 1, 'the first wait');
  expect(run.runs()).toBe(1);
  run.elapse();
  await until(() => run.sleeps.length === 2, 'the second wait');
  expect(run.runs()).toBe(1);
  await run.end();
});

test('a worker client whose run does not watch sees it end after one pass with no wait', async (t) => {
  const run = await startWatch(t, parseArgs(['start', '--watch', 'off']), {
    watching: onOff(false),
  });
  await until(run.ended, 'the run end');
  expect(run.passes()).toBe(1);
  expect(run.sleeps).toStrictEqual([]);
});

test('a worker client who turns watching on during the pass of a run sees it wait for new issues after that pass', async (t) => {
  const watching = onOff(false);
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const run = await startWatch(t, parseArgs(['start', '--watch', 'off']), {
    watching,
    issues: async () => {
      await held;
      return [];
    },
  });
  await until(() => run.passes() === 1, 'the first pass');
  watching.set(true);
  release();
  await until(() => run.sleeps.length === 1, 'the first wait');
  await run.end();
});

test('a worker client who turns watching off during a wait sees the run end at once with no new pass', async (t) => {
  const watching = onOff(true);
  const run = await startWatch(t, parseArgs(['start', '--watch', 'on']), { watching });
  await until(() => run.sleeps.length === 1, 'the first wait');
  watching.set(false);
  await until(run.ended, 'the run end');
  expect(run.passes()).toBe(1);
  expect(run.sleeps).toStrictEqual([1]);
});

test('a user who reads the status of a watch run sees it wait to look again during the wait, then look for an issue once the wait ends', async (t) => {
  const events: Array<Record<string, unknown>> = [];
  let fetches = 0;
  let release = (): void => undefined;
  const held = new Promise<Issue[]>((resolve) => {
    release = () => resolve([]);
  });
  const run = await startWatch(t, parseArgs(['start', '--watch', 'on']), {
    plan: { onEvent: (record) => events.push(record) },
    issues: async () => {
      fetches += 1;
      return fetches === 1 ? [] : held;
    },
  });
  const status = (): string =>
    statusText('1.0.0', '1.0.0', events.reduce(applyEvent, startProgress())).split('\n')[5]!;
  await until(() => run.sleeps.length === 1, 'the first wait');
  expect(status()).toBe('issues: none, next look in 1 minute');
  run.elapse();
  await until(() => run.passes() === 2, 'the second pass');
  expect(status()).toBe('issues: none, looking for one');
  release();
  await run.end();
});

async function workerRun(t: TestContext) {
  const fake = fakeRuns();
  const { socketPath } = await worker(t, fake);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo' });
  await client.next((value) => value.type === 'runs' && value.runs['/repo'] !== undefined);
  const { interrupts: _interrupts, ...controls } = fake.controls();
  const start = async (id: string): Promise<void> => {
    client.send({ type: 'start', root: '/repo', id });
    await client.next((value) => value.type === 'runs' && value.id === id);
  };
  return { controls, start };
}

test('a person who runs start on a watching run that waits between passes sees it look again at once, then wait 1 minute', async (t) => {
  const { controls, start } = await workerRun(t);
  const run = await startWatch(t, parseArgs(['start', '--watch', 'on']), { controls });
  await until(() => run.sleeps.length === 1, 'the first wait');
  run.elapse();
  await until(() => run.sleeps.length === 2, 'the second wait');
  await start('look');
  await until(() => run.sleeps.length === 3, 'the third wait');
  expect(run.passes()).toBe(3);
  expect(run.sleeps).toStrictEqual([1, 2, 1]);
  await run.end();
});

test('a person who runs start on a watching run during a pass sees the run still wait its next back-off after that pass', async (t) => {
  const { controls, start } = await workerRun(t);
  let release = (): void => undefined;
  const held = new Promise<Issue[]>((resolve) => {
    release = () => resolve([]);
  });
  let fetches = 0;
  const run = await startWatch(t, parseArgs(['start', '--watch', 'on']), {
    controls,
    issues: async () => {
      fetches += 1;
      return fetches === 2 ? held : [];
    },
  });
  await until(() => run.sleeps.length === 1, 'the first wait');
  run.elapse();
  await until(() => run.passes() === 2, 'the second pass');
  await start('look');
  release();
  await until(() => run.sleeps.length === 2, 'the second wait');
  await delay(50);
  expect(run.passes()).toBe(2);
  expect(run.sleeps).toStrictEqual([1, 2]);
  await run.end();
});

test('a worker whose npm check before a hunt stops the run sees that run check npm once and start no hunt', async (t) => {
  let checks = 0;
  let answerNpm = (): void => undefined;
  const npmAnswered = new Promise<void>((resolve) => {
    answerNpm = resolve;
  });
  const run = await startWatch(t, parseArgs(['start', '--hunt', 'on']), {
    controls: {
      beforeHunt: async () => {
        checks += 1;
        await npmAnswered;
      },
    },
  });
  await until(() => checks === 1, 'the npm check before the hunt');
  const ended = run.end();
  answerNpm();
  await ended;
  expect(checks).toBe(1);
  expect(run.hunts()).toBe(0);
});

test('a worker client who turns hunting off during the npm check before a hunt sees that run start no hunt', async (t) => {
  const hunting = onOff(true);
  let checks = 0;
  let answerNpm = (): void => undefined;
  const npmAnswered = new Promise<void>((resolve) => {
    answerNpm = resolve;
  });
  const run = await startWatch(t, parseArgs(['start', '--hunt', 'on']), {
    hunting,
    controls: {
      beforeHunt: async () => {
        checks += 1;
        await npmAnswered;
      },
    },
  });
  await until(() => checks === 1, 'the npm check before the hunt');
  hunting.set(false);
  answerNpm();
  await delay(50);
  expect(run.hunts()).toBe(0);
  expect(run.target.events.some((record) => record.kind === 'hunt.start')).toBe(false);
  await run.end();
});

const WATCHING = parseArgs(['start', '--watch', 'on']);

const UNAVAILABLE = /^The implementer agent failed with the account error rate_limit: /;

function unavailable(
  role: string,
  error: 'rate_limit' | 'overloaded' = 'rate_limit',
): AccountError {
  return new AccountError(role, error, 'You have hit your limit.');
}

function statusLine(target: Harness): string {
  return statusText('1.0.0', '1.0.0', target.events.reduce(applyEvent, startProgress())).split(
    '\n',
  )[5]!;
}

function assertNoHandOver(target: Harness): void {
  expect(target.labels.some(({ label }) => label === 'status:needs-human')).toBe(false);
  expect(target.comments.some((body) => body.includes('Hand-over: needs help'))).toBe(false);
  expect(target.events.some((record) => record.kind === 'hand-over')).toBe(false);
}

function unavailableEvents(target: Harness): unknown[][] {
  return target.events
    .filter((record) => record.kind === 'agent.unavailable')
    .map((record) => [record.issue, record.role, record.error]);
}

test('a user of a watching run whose implementer fails with the account error rate_limit sees the run write agent.unavailable and wait 1 minute with no hand-over, then resume the issue at the implementer', async (t) => {
  const run = await startWatch(t, WATCHING, {
    plan: { agentFailures: [undefined, unavailable('implementer')] },
    issues: async () => [ISSUE],
  });
  const { target } = run;
  await until(() => run.sleeps.length === 1, 'the first wait');
  expect(run.sleeps).toStrictEqual([1]);
  expect(run.ended()).toBe(false);
  expect(unavailableEvents(target)).toStrictEqual([[7, 'implementer', 'rate_limit']]);
  const kinds = target.events.map((record) => record.kind);
  expect(kinds.indexOf('watch.wait') > kinds.indexOf('agent.unavailable')).toBeTruthy();
  expect(statusLine(target)).toBe('issues: none, next look in 1 minute');
  const progress = target.events.reduce(applyEvent, startProgress());
  expect(progress.status).toBe('running');
  expect(progress.error).toBe(undefined);
  assertNoHandOver(target);
  const state = (await target.state())!;
  expect(state.phase).toBe('claimed');
  expect(state.handedOver).toBe(undefined);
  expect(target.labels.at(-1)?.label).toBe('status:in-progress');
  expect(target.deleted).toStrictEqual([]);
  run.elapse();
  await until(() => run.sleeps.length === 2, 'the second wait');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'implementer', 'reviewer']);
  expect(target.closed).toStrictEqual([7]);
  assertNoHandOver(target);
});

test('a user of a watching run whose reviewer fails with the account error overloaded in the last review round sees the round given back, and the run resume the issue at that review after the wait', async (t) => {
  const run = await startWatch(t, WATCHING, {
    plan: {
      config: { maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 1 },
      agentFailures: [undefined, undefined, unavailable('reviewer', 'overloaded')],
    },
    issues: async () => [ISSUE],
  });
  const { target } = run;
  await until(() => run.sleeps.length === 1, 'the first wait');
  expect(unavailableEvents(target)).toStrictEqual([[7, 'reviewer', 'overloaded']]);
  const state = (await target.state())!;
  expect(state.phase).toBe('review');
  expect(state.reviewRounds).toBe(0);
  run.elapse();
  await until(() => run.sleeps.length === 2, 'the second wait');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer', 'reviewer']);
  expect(target.closed).toStrictEqual([7]);
  assertNoHandOver(target);
});

test('a user of a watching run whose agent keeps failing with rate_limit sees the waits grow 1, 2, 3, 5, 10, 10 minutes, then go back to 1 minute after an agent call that ends without such a failure', async (t) => {
  const run = await startWatch(t, WATCHING, {
    plan: {
      agentFailures: [
        undefined,
        ...Array.from({ length: 6 }, () => unavailable('implementer')),
        undefined,
        unavailable('reviewer'),
      ],
    },
    issues: async () => [ISSUE],
  });
  for (const wait of [1, 2, 3, 4, 5, 6]) {
    await until(() => run.sleeps.length === wait, `wait ${wait}`);
    run.elapse();
  }
  await until(() => run.sleeps.length === 7, 'the wait after the reviewer failed');
  expect(run.sleeps).toStrictEqual([1, 2, 3, 5, 10, 10, 1]);
  expect(roles(run.target).slice(-2)).toStrictEqual(['implementer', 'reviewer']);
  expect(run.ended()).toBe(false);
});

test('a worker client whose run does not watch and whose implementer fails with rate_limit sees the run end with that error and no wait', async (t) => {
  const run = await startWatch(t, parseArgs(['start', '--watch', 'off']), {
    watching: onOff(false),
    plan: { agentFailures: [undefined, unavailable('implementer')] },
    issues: async () => [ISSUE],
  });
  await until(run.ended, 'the run end');
  const result = await run.end();
  expect(message(result.crash?.failure)).toMatch(UNAVAILABLE);
  expect(run.sleeps).toStrictEqual([]);
  expect(unavailableEvents(run.target)).toStrictEqual([]);
  assertNoHandOver(run.target);
});

test('a worker client who turns watching off during the wait after a rate_limit failure sees the run end at once with that error', async (t) => {
  const watching = onOff(true);
  const run = await startWatch(t, WATCHING, {
    watching,
    plan: { agentFailures: [undefined, unavailable('implementer')] },
    issues: async () => [ISSUE],
  });
  await until(() => run.sleeps.length === 1, 'the first wait');
  watching.set(false);
  await until(run.ended, 'the run end');
  const result = await run.end();
  expect(message(result.crash?.failure)).toMatch(UNAVAILABLE);
  expect(run.runs()).toBe(1);
});

test('a user who stops a watching run during the wait after a rate_limit failure sees the run end at once with no error, and the issue keep its state file', async (t) => {
  const run = await startWatch(t, WATCHING, {
    plan: { agentFailures: [undefined, unavailable('implementer')] },
    issues: async () => [ISSUE],
  });
  await until(() => run.sleeps.length === 1, 'the first wait');
  const result = await run.end();
  expect(result.crash).toBe(undefined);
  expect(run.runs()).toBe(1);
  expect((await run.target.state())?.phase).toBe('claimed');
  assertNoHandOver(run.target);
});

test('a user of a watching run whose implementer fails with the account error billing_error sees the run end with that error and no wait', async (t) => {
  const run = await startWatch(t, WATCHING, {
    plan: {
      agentFailures: [undefined, new AccountError('implementer', 'billing_error', 'No credit.')],
    },
    issues: async () => [ISSUE],
  });
  await until(run.ended, 'the run end');
  const result = await run.end();
  expect(message(result.crash?.failure)).toMatch(
    /^The implementer agent failed with the account error billing_error: /,
  );
  expect(run.sleeps).toStrictEqual([]);
  expect(unavailableEvents(run.target)).toStrictEqual([]);
});
