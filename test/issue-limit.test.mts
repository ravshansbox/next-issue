import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseArgs } from '../src/shared/args.mts';
import type { Issue, IssueSearchStart } from '../src/shared/github.mts';
import { hunter } from '../src/worker/hunt.mts';
import { runIssues } from '../src/worker/loop.mts';
import { pendingIssueBatch } from '../src/worker/pending.mts';
import { processIssue } from '../src/worker/pipeline.mts';
import type { Ports } from '../src/worker/ports.mts';
import { watchRun } from '../src/worker/run.mts';
import { onOff } from '../src/worker/switch.mts';
import { stateDir } from '../src/shared/state.mts';
import { APPROVE, type Harness, harness, ISSUE, type Plan, roles, SAVED } from './harness.mts';
import { until } from './helpers.mts';

const GIVEN_UP: Issue = {
  ...ISSUE,
  number: 3,
  createdAt: '2025-12-01T00:00:00Z',
  labels: ['status:todo', 'status:blocked'],
};
const WAITING: Issue = {
  ...ISSUE,
  number: 4,
  createdAt: '2025-12-02T00:00:00Z',
  labels: ['status:todo', 'status:needs-human'],
};
const OTHER_GIVEN_UP: Issue = { ...GIVEN_UP, number: 5, createdAt: '2025-12-03T00:00:00Z' };

const HAND_OVER_NOTE = {
  author: 'bot',
  body: '### next-issue · Hand-over: needs help\n\nNo fix commit.',
};

function search(issues: Issue[]) {
  return async (
    _repo: Parameters<Ports['openIssues']>[0],
    limit: number,
    labels: string[],
    without: string[] = [],
    every: string[] = [],
    _blocked?: boolean,
    created?: IssueSearchStart,
  ) =>
    issues
      .filter(
        (issue) =>
          (created === undefined ||
            issue.createdAt > created.at ||
            (!created.exclusive && issue.createdAt === created.at)) &&
          (labels.length === 0 || labels.some((label) => issue.labels.includes(label))) &&
          every.every((label) => issue.labels.includes(label)) &&
          !without.some((label) => issue.labels.includes(label)),
      )
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(0, Math.min(limit, 1_000));
}

async function limited(t: TestContext, open: Issue[], plan: Plan = {}): Promise<Harness> {
  const target = await harness(t, {
    open,
    verdicts: [APPROVE],
    config: { issueLimit: 2 },
    ...plan,
  });
  target.context.ports.openIssues = search(open);
  return target;
}

async function outcomes(target: Harness): Promise<Array<[number, string]>> {
  const { context } = target;
  const { reports } = await runIssues({
    issues: (running) => pendingIssueBatch(context, running),
    process: (issue, slot) => processIssue(context, issue, slot),
    stop: () => false,
    concurrency: context.config.concurrency,
  });
  return reports.map((report) => [report.issue, report.outcome]);
}

test('a user whose given-up and waiting issues fill the issue limit gets a newer ready issue claimed and the given-up issue left alone', async (t) => {
  const target = await limited(t, [GIVEN_UP, WAITING, OTHER_GIVEN_UP, ISSUE]);
  assert.deepEqual(await outcomes(target), [
    [4, 'skipped'],
    [7, 'done'],
  ]);
});

test('a user who reopens a completed issue still gets newer ready work landed', async (t) => {
  const reopened = { ...GIVEN_UP, labels: ['status:done'] };
  const target = await limited(t, [reopened, ISSUE], {
    config: { issueLimit: 1 },
  });
  target.context.config.labels.ready = '';
  assert.deepEqual(await outcomes(target), [[ISSUE.number, 'done']]);
});

for (const answered of [false, true]) {
  const candidate = answered ? 'answered hand-over' : 'ready issue';
  test(`a user with one agent slot sees the next ${candidate} start while the older issue waits for base CI`, async (t) => {
    const labels = answered ? [...ISSUE.labels, 'status:needs-human'] : ISSUE.labels;
    const older = { ...ISSUE, number: 3, createdAt: GIVEN_UP.createdAt, labels };
    const open = [older, { ...ISSUE, labels }];
    const target = await limited(t, open, {
      config: { concurrency: 1, issueLimit: 1 },
      verdicts: [APPROVE, APPROVE],
      ...(answered && {
        thread: [HAND_OVER_NOTE, { author: 'owner', body: 'Ready, take it.' }],
        writers: ['owner', 'bot'],
      }),
    });
    const { ports, config } = target.context;
    const openIssues = ports.openIssues;
    ports.openIssues = async (...args) => (args[5] === true ? [] : openIssues(...args));
    const setLabel = ports.setLabel;
    ports.setLabel = async (repo, number, label, remove) => {
      await setLabel(repo, number, label, remove);
      if (number === older.number) {
        older.labels = [label];
      }
    };
    const closeIssue = ports.closeIssue;
    ports.closeIssue = async (repo, number) => {
      await closeIssue(repo, number);
      if (number === older.number) {
        open.shift();
      }
    };
    let nextClaim: ((started: boolean) => void) | undefined;
    const started = new Promise<boolean>((resolve) => {
      nextClaim = resolve;
    });
    const runAgent = ports.runAgent;
    let implementers = 0;
    ports.runAgent = async (recorder, request) => {
      if (request.name === 'implementer' && ++implementers === 2) {
        nextClaim?.(true);
      }
      return runAgent(recorder, request);
    };
    const waitForCiChecks = ports.waitForCiChecks;
    let startedDuringCi: boolean | undefined;
    ports.waitForCiChecks = async (...args) => {
      if (startedDuringCi === undefined) {
        assert.deepEqual(older.labels, [config.labels.inReview]);
        const deadline = setTimeout(() => nextClaim?.(false), 3_000);
        startedDuringCi = await started;
        clearTimeout(deadline);
      }
      return waitForCiChecks(...args);
    };
    assert.deepEqual(await outcomes(target), [
      [older.number, 'done'],
      [ISSUE.number, 'done'],
    ]);
    assert.equal(
      startedDuringCi,
      true,
      'the next implementer should start before base CI completes',
    );
  });
}

test('the worker claims a newer unlabelled issue when the ready requirement is off and a given-up issue fills the limit', async (t) => {
  const givenUp = { ...GIVEN_UP, labels: ['status:blocked'] };
  const unlabelled = { ...ISSUE, labels: [] };
  const target = await limited(t, [givenUp, unlabelled], { config: { issueLimit: 1 } });
  target.context.config.labels.ready = '';
  assert.deepEqual(
    (await outcomes(target)).filter(([issue]) => issue === unlabelled.number),
    [[unlabelled.number, 'done']],
  );
});

for (const status of ['in-progress', 'in-review']) {
  for (const requireReady of [false, true]) {
    const candidate = requireReady ? 'ready' : 'unlabelled';
    const requirement = requireReady ? 'on' : 'off';
    test(`the worker claims newer ${candidate} work past an older ${status} issue with the ready requirement ${requirement}`, async (t) => {
      const readyLabels = requireReady ? ISSUE.labels : [];
      const older = { ...GIVEN_UP, labels: [...readyLabels, `status:${status}`] };
      const newer = { ...ISSUE, labels: readyLabels };
      const target = await limited(t, [older, newer], { config: { issueLimit: 1 } });
      if (!requireReady) {
        target.context.config.labels.ready = '';
      }
      await outcomes(target);
      assert.deepEqual(target.closed, [newer.number]);
    });
  }
}

test('the worker reports an older hand-over as waiting and claims newer unlabelled work with the ready requirement off', async (t) => {
  const waiting = { ...WAITING, labels: ['status:needs-human'] };
  const unlabelled = { ...ISSUE, labels: [] };
  const target = await limited(t, [waiting, unlabelled], { config: { issueLimit: 1 } });
  target.context.config.labels.ready = '';
  assert.deepEqual(await outcomes(target), [
    [waiting.number, 'skipped'],
    [unlabelled.number, 'done'],
  ]);
  assert.deepEqual(target.events.find((event) => event.kind === 'issues')?.waiting, [
    waiting.number,
  ]);
});

test('the worker retries an answered hand-over without a ready label when the ready requirement is off', async (t) => {
  const answered = { ...ISSUE, labels: ['status:needs-human'] };
  const target = await limited(t, [answered], {
    thread: [HAND_OVER_NOTE, { author: 'owner', body: 'Ready, take it.' }],
    writers: ['owner', 'bot'],
  });
  target.context.config.labels.ready = '';
  assert.deepEqual(await outcomes(target), [[answered.number, 'done']]);
});

test('a writer who answers a waiting issue with no state file behind a full issue limit of given-up issues gets it claimed', async (t) => {
  const answered = { ...ISSUE, labels: ['status:todo', 'status:needs-human'] };
  const target = await limited(t, [GIVEN_UP, OTHER_GIVEN_UP, answered], {
    thread: [HAND_OVER_NOTE, { author: 'owner', body: 'Ready, take it.' }],
    writers: ['owner', 'bot'],
  });
  assert.deepEqual(await outcomes(target), [[7, 'done']]);
});

test('a writer who answers a waiting ready issue with no state file behind a full issue limit of waiting issues without the ready label gets it claimed', async (t) => {
  const unready = (number: number, day: string): Issue => ({
    ...ISSUE,
    number,
    createdAt: `2025-12-0${day}T00:00:00Z`,
    labels: ['status:needs-human'],
  });
  const answered = { ...ISSUE, labels: ['status:todo', 'status:needs-human'] };
  const target = await limited(t, [unready(3, '1'), unready(5, '2'), answered], {
    thread: [HAND_OVER_NOTE, { author: 'owner', body: 'Ready, take it.' }],
    writers: ['owner', 'bot'],
  });
  assert.deepEqual(await outcomes(target), [[7, 'done']]);
});

test('a user who answers a newer hand-over sees a fresh clone claim it past an older unanswered hand-over', async (t) => {
  const answered = { ...ISSUE, labels: [...ISSUE.labels, 'status:needs-human'] };
  const target = await limited(t, [WAITING, answered], {
    config: { issueLimit: 1 },
    thread: [HAND_OVER_NOTE, { author: 'owner', body: 'Ready, take it.' }],
    writers: ['owner', 'bot'],
  });
  const threadComments = target.context.ports.threadComments;
  target.context.ports.threadComments = (repo, number) =>
    number === WAITING.number ? Promise.resolve([HAND_OVER_NOTE]) : threadComments(repo, number);

  assert.deepEqual(await outcomes(target), [
    [WAITING.number, 'skipped'],
    [answered.number, 'done'],
  ]);
});

test('a user who hunts with given-up and waiting issues filling the issue limit sees the hunter count a newer ready issue', async (t) => {
  const target = await limited(t, [GIVEN_UP, WAITING, OTHER_GIVEN_UP, ISSUE]);
  target.context.ports.openBlockers = async () => [];
  const ready = await hunter(target.context).ready(new Set(), new Set());
  assert.deepEqual(
    ready.map((issue) => issue.number),
    [7],
  );
});

for (const answered of [true, false]) {
  const action = answered ? 'answers a hand-over' : 'leaves a hand-over unanswered';
  const outcome = answered ? 'fills' : 'does not fill';
  test(`a maintainer who ${action} ${outcome} the hunt cap without removing the hand-over label`, async (t) => {
    const target = await limited(t, [WAITING], {
      config: { huntCap: 1 },
      thread: [HAND_OVER_NOTE, ...(answered ? [{ author: 'owner', body: 'Ready, take it.' }] : [])],
      writers: ['owner', 'bot'],
    });
    target.context.ports.openBlockers = async () => [];

    const ready = await hunter(target.context).ready(new Set(), new Set());
    assert.deepEqual(await outcomes(target), [[WAITING.number, answered ? 'done' : 'skipped']]);
    assert.deepEqual(
      ready.map((issue) => issue.number),
      answered ? [WAITING.number] : [],
    );
  });
}

test('a maintainer who answers a saved hand-over without the ready label fills the hunt cap', async (t) => {
  const answered = { ...ISSUE, labels: ['status:needs-human'] };
  const target = await limited(t, [answered], {
    config: { huntCap: 1 },
    saved: { ...SAVED, phase: 'claimed', handedOver: true },
    thread: [HAND_OVER_NOTE, { author: 'owner', body: 'Ready, take it.' }],
    writers: ['owner', 'bot'],
  });
  target.context.ports.openBlockers = async () => [];

  const ready = await hunter(target.context).ready(new Set(), new Set());
  assert.deepEqual(await outcomes(target), [[answered.number, 'done']]);
  assert.deepEqual(
    ready.map((issue) => issue.number),
    [answered.number],
  );
});

test('the hunter counts a saved in-progress issue that the watch can resume', async (t) => {
  const stopped = { ...ISSUE, labels: ['status:todo', 'status:in-progress'] };
  const target = await harness(t, {
    open: [stopped],
    saved: { ...SAVED, phase: 'review' },
    config: { huntCap: 1 },
  });
  target.context.ports.openBlockers = async () => [];
  const batch = await pendingIssueBatch(target.context);
  assert.deepEqual(
    batch.issues.map((issue) => issue.number),
    [stopped.number],
  );
  const ready = await hunter(target.context).ready(new Set(), new Set());
  assert.deepEqual(
    ready.map((issue) => issue.number),
    [stopped.number],
  );
});

test('the hunter leaves out a saved preserved-worktree hand-over that waits for a reply', async (t) => {
  const stopped = { ...ISSUE, labels: ['status:todo', 'status:in-progress'] };
  const target = await limited(t, [stopped], {
    config: { huntCap: 1 },
    saved: { ...SAVED, pendingHandOver: { reason: 'No fix commit.', preserveWorktree: true } },
  });
  target.context.ports.openBlockers = async () => [];
  const ready = await hunter(target.context).ready(new Set(), new Set());
  assert.deepEqual(await outcomes(target), [[stopped.number, 'skipped']]);
  assert.deepEqual(ready, []);
});

test('the hunter skips a hand-over with unreadable state and counts a newer answered hand-over', async (t) => {
  const answered = { ...ISSUE, labels: [...ISSUE.labels, 'status:needs-human'] };
  const target = await limited(t, [WAITING, answered], {
    config: { huntCap: 1 },
    saved: { ...SAVED, issue: WAITING.number },
    thread: [HAND_OVER_NOTE, { author: 'owner', body: 'Ready, take it.' }],
    writers: ['owner', 'bot'],
  });
  await writeFile(join(stateDir(target.context.repo.root), `${WAITING.number}.json`), '{');
  target.context.ports.openBlockers = async () => [];

  const ready = await hunter(target.context).ready(new Set(), new Set());
  assert.deepEqual(
    ready.map((issue) => issue.number),
    [answered.number],
  );
});

test('the hunter counts newer unlabelled work when an older hand-over fills the search limit and the ready requirement is off', async (t) => {
  const waiting = { ...WAITING, labels: ['status:needs-human'] };
  const unlabelled = { ...ISSUE, labels: [] };
  const target = await limited(t, [waiting, unlabelled], { config: { issueLimit: 1, huntCap: 1 } });
  target.context.config.labels.ready = '';
  target.context.ports.openBlockers = async () => [];
  const ready = await hunter(target.context).ready(new Set(), new Set());
  assert.deepEqual(
    ready.map((issue) => issue.number),
    [unlabelled.number],
  );
});

test('a user who hunts after reopening a completed issue sees newer unlabelled work count towards huntCap', async (t) => {
  const reopened = { ...GIVEN_UP, labels: ['status:done'] };
  const unlabelled = { ...ISSUE, labels: [] };
  const target = await limited(t, [reopened, unlabelled], {
    config: { issueLimit: 1, huntCap: 1 },
  });
  target.context.config.labels.ready = '';
  target.context.ports.openBlockers = async () => [];
  const ready = await hunter(target.context).ready(new Set(), new Set());
  assert.deepEqual(
    ready.map((issue) => issue.number),
    [unlabelled.number],
  );
});

const FOREIGN: Issue = {
  ...ISSUE,
  number: 3,
  createdAt: '2025-12-01T00:00:00Z',
  labels: [...ISSUE.labels, `machine:${hostname()}-other`],
};

test('the worker claims a newer ready issue when an older foreign issue fills the search limit', async (t) => {
  const target = await limited(t, [FOREIGN, ISSUE], { config: { issueLimit: 1 } });
  assert.deepEqual(await outcomes(target), [[ISSUE.number, 'done']]);
});

test('the worker claims an answered hand-over when an older foreign hand-over fills the search limit', async (t) => {
  const waiting = { ...WAITING, labels: [...ISSUE.labels, 'status:needs-human'] };
  const foreign = { ...FOREIGN, labels: [...FOREIGN.labels, 'status:needs-human'] };
  const target = await limited(t, [foreign, waiting], {
    config: { issueLimit: 1 },
    thread: [HAND_OVER_NOTE, { author: 'owner', body: 'Ready, take it.' }],
    writers: ['owner', 'bot'],
  });
  assert.deepEqual(await outcomes(target), [[waiting.number, 'done']]);
});

for (const handOver of [false, true]) {
  const candidate = handOver ? 'an answered hand-over' : 'a ready issue';
  test(`the worker claims ${candidate} beyond GitHub's search cap`, async (t) => {
    const extraLabels = handOver ? ['status:needs-human'] : [];
    const eligible = {
      ...ISSUE,
      createdAt: WAITING.createdAt,
      labels: [...ISSUE.labels, ...extraLabels],
    };
    const foreign = Array.from({ length: 1_000 }, (_, index) => ({
      ...FOREIGN,
      number: 100 + index,
      createdAt: handOver && index === 999 ? eligible.createdAt : FOREIGN.createdAt,
      labels: [...FOREIGN.labels, ...extraLabels],
    }));
    const target = await limited(t, [...foreign, eligible], {
      config: { issueLimit: 1 },
      thread: [HAND_OVER_NOTE, { author: 'owner', body: 'Ready, take it.' }],
      writers: ['owner', 'bot'],
    });
    assert.deepEqual(await outcomes(target), [[eligible.number, 'done']]);
  });
}

test('the hunter excludes foreign ready issues from the count that limits hunting', async (t) => {
  const target = await limited(t, [FOREIGN], { config: { issueLimit: 1, huntCap: 1 } });
  target.context.ports.openBlockers = async () => [];
  assert.deepEqual(
    (await hunter(target.context).ready(new Set(), new Set())).map((issue) => issue.number),
    [],
  );
});

for (const label of ['status:in-progress', 'status:in-review']) {
  for (const blocked of [false, true]) {
    const dependency = blocked ? ' that depends on it' : '';
    test(`a user who hunts during ${label} work sees no hunter agent when newer work${dependency} fills the cap`, async (t) => {
      const older = { ...GIVEN_UP, labels: [label] };
      const target = await limited(t, [older, ISSUE], {
        config: { issueLimit: 1, huntCap: 1 },
      });
      target.context.config.labels.ready = '';
      target.context.ports.openBlockers = async (_repo, number) =>
        blocked && number === ISSUE.number ? [`#${older.number}`] : [];
      const hunting = onOff(false);
      let stopped = false;
      const result = await watchRun(
        parseArgs(['start', '--hunt', 'on']),
        {
          issues: async () => [older],
          process: async (issue) => {
            hunting.set(true);
            await until(
              () => target.events.some((record) => record.kind === 'hunt.wait'),
              'the hunt wait with newer work filling the cap',
            );
            stopped = true;
            return { issue: issue.number, outcome: 'done', ciFixes: 0, reviewRounds: 0, ms: 0 };
          },
          stop: () => stopped,
        },
        target.context,
        {
          hunting,
          watching: onOff(true),
          interrupts: {
            afterIssue: () => stopped,
            afterRound: () => false,
            sleep: async () => false,
          },
        },
        async () => undefined,
      );
      assert.ifError(result.crash?.failure);
      assert.deepEqual(roles(target), []);
    });
  }
}

const BLOCKED_ONE: Issue = { ...ISSUE, number: 3, createdAt: '2025-12-01T00:00:00Z' };
const BLOCKED_TWO: Issue = { ...ISSUE, number: 4, createdAt: '2025-12-02T00:00:00Z' };
const BLOCKED_THREE: Issue = { ...ISSUE, number: 5, createdAt: '2025-12-03T00:00:00Z' };
const BLOCKED = new Set([3, 4, 5]);

for (const startsAtExhaustion of [false, true]) {
  const timing = startsAtExhaustion
    ? 'during the final duplicate-only read'
    : 'during the first read';
  test(`a user who hunts across search pages sees no hunter agent when a blocker starts ${timing}`, async (t) => {
    const target = await limited(
      t,
      startsAtExhaustion ? [BLOCKED_ONE] : [BLOCKED_ONE, BLOCKED_TWO],
      {
        config: { issueLimit: 1, huntCap: 1 },
      },
    );
    const { ports } = target.context;
    const openIssues = ports.openIssues;
    let start = () => {};
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    let finishSearch = () => {};
    const finalRead = new Promise<void>((resolve) => {
      finishSearch = resolve;
    });
    ports.openIssues = async (...args) => {
      if (startsAtExhaustion && args[5] === true && args[1] > 1) {
        finishSearch();
        await started;
      } else if (!startsAtExhaustion) {
        await started;
      }
      return args[5] === false ? [] : openIssues(...args);
    };
    ports.openBlockers = async (_repo, issue) =>
      !startsAtExhaustion && issue === BLOCKED_ONE.number
        ? [`#${BLOCKED_TWO.number}`]
        : [`#${ISSUE.number}`];
    let stopped = false;
    const result = await watchRun(
      parseArgs(['start', '--hunt', 'on']),
      {
        issues: async () => {
          if (startsAtExhaustion) {
            await finalRead;
          }
          return [ISSUE];
        },
        process: async (issue) => {
          start();
          await until(
            () => target.events.some((record) => record.kind === 'hunt.wait'),
            'the hunt wait with the cross-page chain filling the cap',
          );
          stopped = true;
          return { issue: issue.number, outcome: 'done', ciFixes: 0, reviewRounds: 0, ms: 0 };
        },
        stop: () => stopped,
      },
      target.context,
      {
        hunting: onOff(true),
        watching: onOff(true),
        interrupts: {
          afterIssue: () => stopped,
          afterRound: () => false,
          sleep: async () => false,
        },
      },
      async () => undefined,
    );
    assert.ifError(result.crash?.failure);
    assert.deepEqual(roles(target), []);
  });
}

for (const movable of [true, false]) {
  const outcome = movable ? 'counts the waiting work' : 'leaves the waiting work out';
  test(`a user who hunts with a dependency chain across search pages ${outcome}`, async (t) => {
    const target = await limited(t, [BLOCKED_ONE, BLOCKED_TWO], {
      config: { issueLimit: 1, huntCap: 1 },
    });
    const { ports } = target.context;
    const openIssues = ports.openIssues;
    ports.openIssues = (...args) => (args[5] === false ? Promise.resolve([]) : openIssues(...args));
    ports.openBlockers = async (_repo, issue) =>
      issue === BLOCKED_ONE.number ? [`#${BLOCKED_TWO.number}`] : [`#${ISSUE.number}`];

    const running = new Set(movable ? [ISSUE.number] : []);
    const ready = await hunter(target.context).ready(running, new Set());
    assert.equal(ready.length >= target.context.config.huntCap, movable);
  });
}

async function blockedFirst(t: TestContext): Promise<Harness> {
  const open = [BLOCKED_ONE, BLOCKED_TWO, BLOCKED_THREE, ISSUE];
  const target = await limited(t, open);
  const { ports } = target.context;
  ports.openIssues = async (repo, limit, labels, without, every, blocked) =>
    search(open.filter((issue) => blocked === undefined || BLOCKED.has(issue.number) === blocked))(
      repo,
      limit,
      labels,
      without,
      every,
      blocked,
    );
  ports.openBlockers = async (_repo, issue) => (BLOCKED.has(issue) ? ['#99'] : []);
  return target;
}

test('a user whose blocked ready issues fill the issue limit gets a newer unblocked ready issue claimed', async (t) => {
  const target = await blockedFirst(t);
  assert.deepEqual(await outcomes(target), [
    [3, 'skipped'],
    [4, 'skipped'],
    [7, 'done'],
    [3, 'skipped'],
    [4, 'skipped'],
  ]);
});

test('a user who hunts with blocked ready issues filling the issue limit sees the hunter count a newer unblocked ready issue', async (t) => {
  const target = await blockedFirst(t);
  const ready = await hunter(target.context).ready(new Set(), new Set());
  assert.deepEqual(
    ready.map((issue) => issue.number),
    [7],
  );
});
