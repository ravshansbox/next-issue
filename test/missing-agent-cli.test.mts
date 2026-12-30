import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type TestContext, vi } from 'vitest';
import { parseArgs } from '../src/shared/args.mts';
import { message } from '../src/shared/errors.mts';
import { runIssues } from '../src/worker/loop.mts';
import { pendingIssueBatch } from '../src/worker/pending.mts';
import { processIssue } from '../src/worker/pipeline.mts';
import { PORTS } from '../src/worker/ports.mts';
import { runRepo } from '../src/worker/run.mts';
import { onOff } from '../src/worker/switch.mts';
import { watchIssues } from '../src/worker/watch.mts';
import { idleGh } from './fake-gh.mts';
import { type Harness, harness, ISSUE, roles } from './harness.mts';
import { repository, writeConfig } from './helpers.mts';
import { tempDir } from './temp-dir.mts';

const OPEN = [1, 2, 3].map((number) => ({
  ...ISSUE,
  number,
  createdAt: `2026-01-0${number}T00:00:00Z`,
}));

const NOT_FOUND = 'The qa agent could not start: pi was not found on PATH.';

async function withoutAgentCli(t: TestContext): Promise<Harness> {
  const target = await harness(t, { open: OPEN, config: { cli: 'pi' } });
  const { ports, repo } = target.context;
  await mkdir(join(repo.root, 'worktree'));
  const otherCli = await tempDir();
  await writeFile(join(otherCli, 'claude'), '#!/bin/sh\nexit 0\n');
  await chmod(join(otherCli, 'claude'), 0o755);
  vi.stubEnv('PATH', otherCli);
  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  ports.runAgent = PORTS.runAgent;
  return target;
}

function assertNoHandOver(target: Harness): void {
  const handedOver = target.labels
    .filter(({ label }) => label === 'status:needs-human')
    .map(({ number }) => number);
  expect(handedOver, target.comments.join('\n')).toStrictEqual([]);
  expect(target.comments.filter((body) => body.includes('Hand-over'))).toStrictEqual([]);
}

test('a user who starts a run while the configured agent CLI is not installed sees the run fail naming it, with no issue handed over and the later issues left alone', async (t) => {
  const target = await withoutAgentCli(t);
  const { context } = target;

  const result = await runIssues({
    issues: (running) => pendingIssueBatch(context, running),
    process: (issue, slot) => processIssue(context, issue, slot),
    stop: () => false,
    concurrency: 1,
  });

  assertNoHandOver(target);
  expect(message(result.crash?.failure)).toBe(NOT_FOUND);
  expect([...new Set(target.machines)]).toStrictEqual([1]);
});

test('a user who watches while the configured agent CLI is not installed sees the run fail naming it without a wait', async (t) => {
  const target = await withoutAgentCli(t);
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
  expect(message(result.crash?.failure)).toBe(NOT_FOUND);
  expect(waits).toStrictEqual([]);
  expect([...new Set(target.machines)]).toStrictEqual([1]);
});

test('a user who installs the missing agent CLI and starts again sees the claimed issue resumed and finished', async (t) => {
  const first = await withoutAgentCli(t);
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

test('a user with no cli configured and no agent CLI on PATH who starts a run sees it fail naming the supported CLIs and how to install one, with no issue handed over', async (t) => {
  vi.stubEnv('PATH', await tempDir());
  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const target = await harness(t, { open: OPEN });
  const { context } = target;
  await mkdir(join(context.repo.root, 'worktree'));
  context.ports.runAgent = PORTS.runAgent;

  const result = await runIssues({
    issues: (running) => pendingIssueBatch(context, running),
    process: (issue, slot) => processIssue(context, issue, slot),
    stop: () => false,
    concurrency: 1,
  });

  const failure = message(result.crash?.failure);
  expect(failure).toMatch(/\bpi\b/);
  expect(failure).toMatch(/\bclaude\b/);
  expect(failure).toMatch(/\bcodex\b/);
  expect(failure).toMatch(/install/i);
  expect(failure).toContain('PATH');
  assertNoHandOver(target);
});

async function failureWithoutAgentCli(
  t: TestContext,
  path: string,
  config?: { cli: 'claude' },
): Promise<string> {
  vi.stubEnv('PATH', path);
  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const target = await harness(t, { open: OPEN, ...(config && { config }) });
  const { context } = target;
  await mkdir(join(context.repo.root, 'worktree'));
  context.ports.runAgent = PORTS.runAgent;

  const result = await runIssues({
    issues: (running) => pendingIssueBatch(context, running),
    process: (issue, slot) => processIssue(context, issue, slot),
    stop: () => false,
    concurrency: 1,
  });

  assertNoHandOver(target);
  return message(result.crash?.failure);
}

test('a user with no cli configured and only a pi file that is not executable on PATH who starts a run sees it fail naming the supported CLIs and how to install one', async (t) => {
  const path = await tempDir();
  await writeFile(join(path, 'pi'), '#!/bin/sh\nexit 0\n');
  await chmod(join(path, 'pi'), 0o644);

  const failure = await failureWithoutAgentCli(t, path);

  expect(failure).toContain('Install pi, claude or codex and make it available on PATH.');
});

test('a user whose configured cli is not installed and who has no other agent CLI sees the run fail without advice to install a different one', async (t) => {
  const failure = await failureWithoutAgentCli(t, await tempDir(), { cli: 'claude' });

  expect(failure).toBe('The qa agent could not start: claude was not found on PATH.');
});

test(
  'a user who chooses --cli pi for a going run on the detected default and then has no agent CLI on PATH sees the failure without advice to install a different one',
  { timeout: 60_000 },
  async (t) => {
    const root = await repository('git@github.com:acme/joined.git');
    await writeConfig(root, { huntCap: 1 });
    await idleGh(t);
    const installed = await tempDir();
    await writeFile(join(installed, 'pi'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    vi.stubEnv('PATH', `${installed}:${process.env['PATH']}`);
    t.onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.spyOn(PORTS, 'openIssues').mockResolvedValue([]);
    vi.spyOn(PORTS, 'ensureLabel').mockResolvedValue(undefined);
    vi.spyOn(PORTS, 'huntWorktree').mockResolvedValue({ path: root, commit: 'base' });
    vi.spyOn(PORTS, 'discardChanges').mockResolvedValue(false);
    const failures: string[] = [];
    const { runAgent } = PORTS;
    let ask: () => void;
    const asked = new Promise<void>((resolve) => {
      ask = resolve;
    });
    vi.spyOn(PORTS, 'runAgent').mockImplementation(async (recorder, request) => {
      ask();
      vi.stubEnv('PATH', await tempDir());
      return runAgent(recorder, request).catch((error: unknown) => {
        failures.push(message(error));
        throw error;
      });
    });

    await runRepo(root, parseArgs(['start', '--watch', 'on', '--hunt', 'on']), {
      interrupts: {
        afterIssue: () => false,
        afterRound: () => false,
        sleep: () => asked.then(() => false),
      },
      hunting: onOff(true),
      watching: onOff(true),
      claimCli: () => 'pi',
      output: () => undefined,
    }).catch(() => undefined);

    expect(failures).toStrictEqual(['The hunter agent could not start: pi was not found on PATH.']);
  },
);

test('a user who chooses --cli pi after an issue is claimed on the detected default and then has no agent CLI on PATH sees the failure still advise installing one', async (t) => {
  const installed = await tempDir();
  await writeFile(join(installed, 'pi'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  vi.stubEnv('PATH', installed);
  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const target = await harness(t, { open: OPEN });
  const { context } = target;
  await mkdir(join(context.repo.root, 'worktree'));
  const emptyPath = await tempDir();
  const { runAgent } = context.ports;
  context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'qa') {
      context.config = { ...context.config, cliDefaulted: false };
      return runAgent(recorder, request);
    }
    vi.stubEnv('PATH', emptyPath);
    return PORTS.runAgent(recorder, request);
  };

  const result = await runIssues({
    issues: (running) => pendingIssueBatch(context, running),
    process: (issue, slot) => processIssue(context, issue, slot),
    stop: () => false,
    concurrency: 1,
  });

  expect(message(result.crash?.failure)).toContain(
    'Install pi, claude or codex and make it available on PATH.',
  );
  assertNoHandOver(target);
});
