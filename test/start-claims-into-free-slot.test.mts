import { setTimeout as delay } from 'node:timers/promises';
import { expect, test, type TestContext } from 'vitest';
import { parseArgs } from '../src/shared/args.mts';
import type { Issue } from '../src/shared/github.mts';
import { pendingIssueBatch } from '../src/worker/pending.mts';
import { processIssue } from '../src/worker/pipeline.mts';
import { watchRun } from '../src/worker/run.mts';
import { APPROVE, harness, ISSUE } from './harness.mts';
import { until } from './helpers.mts';
import { queueLines } from './queue.mts';
import { connect, fakeRegistry, fakeRuns, worker } from './worker-harness.mts';

const WAIT_MS = 2000;

const LATER: Issue = { ...ISSUE, number: 8, createdAt: '2026-01-02T00:00:00Z' };

async function runWithHeldImplementer(t: TestContext, concurrency: number) {
  const fake = fakeRuns();
  const registry = await fakeRegistry(t, { version: '2.0.0' });
  const { socketPath } = await worker(t, fake, '2.0.0', undefined, registry.url);
  const client = await connect(t, socketPath);
  client.send({ type: 'start', root: '/repo', args: ['--watch', 'on'] });
  await client.next((value) => value.type === 'runs' && value.runs['/repo'] !== undefined);

  const open = [ISSUE];
  const target = await harness(t, {
    open,
    verdicts: [APPROVE, APPROVE],
    config: { concurrency },
  });
  const { context } = target;
  const order: string[] = [];
  let finishImplementer = (): void => undefined;
  const implementerHeld = new Promise<void>((resolve) => {
    finishImplementer = resolve;
  });
  let laterStarted = (): void => undefined;
  const later = new Promise<void>((resolve) => {
    laterStarted = resolve;
  });
  const runAgent = context.ports.runAgent;
  context.ports.runAgent = async (recorder, request) => {
    const issue = /# Issue #(\d+)/.exec(request.prompt)?.[1];
    order.push(`${request.name} #${issue}`);
    if (issue === '8') {
      laterStarted();
    }
    if (request.name === 'implementer' && issue === '7') {
      await implementerHeld;
      order.push('implementer #7 ends');
    }
    return runAgent(recorder, request);
  };

  let stopped = false;
  const { interrupts } = fake.controls();
  const run = watchRun(
    parseArgs(['start']),
    {
      issues: (running) => pendingIssueBatch(context, running),
      process: (issue, slot) => processIssue(context, issue, slot),
      stop: () => stopped || interrupts.afterIssue(),
      concurrency,
    },
    context,
    {
      ...fake.controls(),
      interrupts: {
        ...interrupts,
        sleep: async () => {
          stopped = true;
          return false;
        },
      },
    },
    async () => undefined,
  );
  await until(() => order.includes('implementer #7'), 'the implementer of #7');
  open.push(LATER);

  return {
    client,
    order,
    status: () => queueLines(target),
    start: async (id: string, cancelStop = false) => {
      client.send({ type: 'start', root: '/repo', id, cancelStop });
      await client.next((value) => 'id' in value && value.id === id);
    },
    stop: async () => {
      client.send({ type: 'stop', root: '/repo', id: 'stop' });
      await client.next((value) => 'id' in value && value.id === 'stop');
    },
    scheduleUpgrade: () => {
      stopped = true;
    },
    waitForLater: () => Promise.race([later, delay(WAIT_MS)]),
    finish: async () => {
      finishImplementer();
      await run;
    },
  };
}

test('a user with concurrency 2 who files an issue and runs start while one other issue is implemented sees the new issue worked on in the free slot', async (t) => {
  const run = await runWithHeldImplementer(t, 2);

  await run.start('after-filing');
  await run.waitForLater();
  await run.finish();

  expect(run.order).toContain('qa #8');
  expect(run.order.indexOf('qa #8')).toBeLessThan(run.order.indexOf('implementer #7 ends'));
});

test('a user with concurrency 1 who files an issue and runs start while the only slot is busy sees it pending in status and worked on once the slot frees', async (t) => {
  const run = await runWithHeldImplementer(t, 1);

  await run.start('after-filing');
  try {
    await expect.poll(run.status).toContain('pending: #8');
    expect(run.order).not.toContain('qa #8');
  } finally {
    await run.finish();
  }

  expect(run.order).toContain('qa #8');
  expect(run.order.indexOf('qa #8')).toBeGreaterThan(run.order.indexOf('reviewer #7'));
});

test('a user who files an issue and runs start while the run waits to upgrade sees it pending in status and left unclaimed', async (t) => {
  const run = await runWithHeldImplementer(t, 2);
  run.scheduleUpgrade();

  await run.start('during-upgrade');
  try {
    await expect.poll(run.status).toContain('pending: #8');
  } finally {
    await run.finish();
  }

  expect(run.order).not.toContain('qa #8');
});

test('a user who runs start without cancelling a scheduled stop sees a newly filed issue left unclaimed when the run ends', async (t) => {
  const run = await runWithHeldImplementer(t, 2);
  await run.stop();

  await run.start('without-cancel');
  await run.finish();

  expect(run.order).not.toContain('qa #8');
});

test('a user who cancels a scheduled stop with start while one issue is implemented sees a newly filed issue worked on in the free slot', async (t) => {
  const run = await runWithHeldImplementer(t, 2);
  await run.stop();

  await run.start('with-cancel', true);
  await run.waitForLater();
  await run.finish();

  expect(run.order).toContain('qa #8');
  expect(run.order.indexOf('qa #8')).toBeLessThan(run.order.indexOf('implementer #7 ends'));
});
