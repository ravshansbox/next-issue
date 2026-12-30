import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type TestContext } from 'vitest';
import type { Config } from '../src/shared/config.mts';
import { message } from '../src/shared/errors.mts';
import { runIssues } from '../src/worker/loop.mts';
import { pendingIssueBatch } from '../src/worker/pending.mts';
import { processIssue } from '../src/worker/pipeline.mts';
import { PORTS } from '../src/worker/ports.mts';
import { watchIssues } from '../src/worker/watch.mts';
import { changes, type Harness, harness, ISSUE, type Plan, roles } from './harness.mts';

const OPEN = [1, 2, 3].map((number) => ({
  ...ISSUE,
  number,
  createdAt: `2026-01-0${number}T00:00:00Z`,
}));

const PI_MODEL = 'anthropic/claude-opus-4-5';
const NOT_CLAUDE = `The model ${PI_MODEL} is not a Claude model ID. Use an ID such as opus.`;

const SETTINGS: Array<{ mistake: string; config: Partial<Config>; error: string }> = [
  {
    mistake: 'starts with --cli claude while models.default holds a pi model ID',
    config: { cli: 'claude', models: { default: PI_MODEL } },
    error: NOT_CLAUDE,
  },
  {
    mistake: 'starts with --cli claude while models.default holds a thinking level of pi',
    config: { cli: 'claude', models: { default: 'opus:minimal' } },
    error:
      'The thinking level minimal of the model opus:minimal is not supported by claude. Use one of: low, medium, high, xhigh, max.',
  },
  {
    mistake: 'mistypes the thinking level in models.default',
    config: { models: { default: 'claude:opus:hihg' } },
    error:
      'The thinking level hihg of the model opus:hihg is not supported by claude. Use one of: low, medium, high, xhigh, max.',
  },
];

const ROLES: Array<{ role: string; models: Config['models']; plan: Plan }> = [
  { role: 'implementer', models: { implementer: PI_MODEL }, plan: {} },
  { role: 'reviewer', models: { reviewer: PI_MODEL }, plan: {} },
  {
    role: 'fixer',
    models: { fixer: PI_MODEL },
    plan: { verdicts: [changes('The count is wrong.')] },
  },
];

async function withRejectedModel(t: TestContext, plan: Plan, role?: string): Promise<Harness> {
  const target = await harness(t, { open: OPEN, ...plan });
  const { ports, repo } = target.context;
  await mkdir(join(repo.root, 'worktree'));
  const scripted = ports.runAgent;
  ports.runAgent = (recorder, request) =>
    role === undefined || request.name === role
      ? PORTS.runAgent(recorder, request)
      : scripted(recorder, request);
  return target;
}

function run(target: Harness): ReturnType<typeof runIssues> {
  const { context } = target;
  return runIssues({
    issues: (running) => pendingIssueBatch(context, running),
    process: (issue, slot) => processIssue(context, issue, slot),
    stop: () => false,
    concurrency: 1,
  });
}

function assertNoHandOver(target: Harness): void {
  const handedOver = target.labels
    .filter(({ label }) => label === 'status:needs-human')
    .map(({ number }) => number);
  expect(handedOver, target.comments.join('\n')).toStrictEqual([]);
  expect(target.comments.filter((body) => body.includes('Hand-over'))).toStrictEqual([]);
}

for (const { mistake, config, error } of SETTINGS) {
  test(`a user who ${mistake} sees the run fail naming the model, with no issue handed over and the later issues left alone`, async (t) => {
    const target = await withRejectedModel(t, { config });

    const result = await run(target);

    assertNoHandOver(target);
    expect(message(result.crash?.failure)).toBe(error);
    expect([...new Set(target.machines)]).toStrictEqual([1]);
  });
}

for (const { role, models, plan } of ROLES) {
  test(`a user whose ${role} model is rejected by the CLI sees the run fail naming the model, with no issue handed over and the later issues left alone`, async (t) => {
    const target = await withRejectedModel(t, { ...plan, config: { cli: 'claude', models } }, role);

    const result = await run(target);

    assertNoHandOver(target);
    expect(message(result.crash?.failure)).toBe(NOT_CLAUDE);
    expect([...new Set(target.machines)]).toStrictEqual([1]);
  });
}

test('a user whose reviewer list holds a thinking level that the CLI does not support sees the run fail naming the model, with no issue handed over and the later issues left alone', async (t) => {
  const models = { reviewer: ['opus:off'] as unknown as string };
  const target = await withRejectedModel(t, { config: { cli: 'claude', models } }, 'reviewer');

  const result = await run(target);

  assertNoHandOver(target);
  expect(message(result.crash?.failure)).toBe(
    'The thinking level off of the model opus:off is not supported by claude. Use one of: low, medium, high, xhigh, max.',
  );
  expect([...new Set(target.machines)]).toStrictEqual([1]);
});

test('a user who watches while the CLI cannot use the configured model sees the run fail naming the model without a wait', async (t) => {
  const target = await withRejectedModel(t, {
    config: { cli: 'claude', models: { default: PI_MODEL } },
  });
  const { context } = target;
  const waits: number[] = [];

  const result = await watchIssues({
    issues: (running) => pendingIssueBatch(context, running),
    process: (issue, slot) => processIssue(context, issue, slot),
    stop: () => false,
    concurrency: 1,
    wait: async (minutes) => {
      waits.push(minutes);
      return false;
    },
    passEnd: async () => undefined,
    unreadable: () => undefined,
    unavailable: () => undefined,
    agentCalls: () => context.availableAgentCalls,
  });

  assertNoHandOver(target);
  expect(message(result.crash?.failure)).toBe(NOT_CLAUDE);
  expect(waits).toStrictEqual([]);
  expect([...new Set(target.machines)]).toStrictEqual([1]);
});

test('a user who corrects the rejected model setting and starts again sees the claimed issue resumed and finished', async (t) => {
  const first = await withRejectedModel(t, {
    config: { cli: 'claude', models: { default: PI_MODEL } },
  });
  await first.run().catch(() => undefined);
  const saved = (await first.state())!;

  const next = await harness(t, {
    saved,
    issue: { ...ISSUE, labels: ['status:in-progress'] },
  });
  const report = await next.run();

  assertNoHandOver(first);
  expect(report.outcome).toBe('done');
  expect(roles(next)).toStrictEqual(['qa', 'implementer', 'reviewer']);
});
