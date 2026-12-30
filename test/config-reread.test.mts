import { appendFile, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type TestContext, vi } from 'vitest';
import type { AgentRequest } from '../src/worker/agents.mts';
import { parseArgs } from '../src/shared/args.mts';
import { CONFIG_FILE } from '../src/shared/config-fields.mts';
import { setConfigValue } from '../src/shared/config.mts';
import { run } from '../src/shared/exec.mts';
import type { Fields } from '../src/shared/render.mts';
import type { WorkerMessage } from '../src/shared/protocol.mts';
import { runsDir } from '../src/shared/state.mts';
import { PORTS } from '../src/worker/ports.mts';
import { runRepo } from '../src/worker/run.mts';
import { startWorker } from '../src/worker/serve.mts';
import { onOff } from '../src/worker/switch.mts';
import { idleGh } from './fake-gh.mts';
import { HARNESS_COMMANDS, ISSUE, result } from './harness.mts';
import { repository, until, writeConfig } from './helpers.mts';
import { tempDir } from './temp-dir.mts';
import { connect } from './worker-harness.mts';

async function configuredRoot(t: TestContext, fields: Record<string, unknown>): Promise<string> {
  const root = await repository('git@github.com:acme/reread.git');
  await writeConfig(root, fields);
  await idleGh(t);
  return root;
}

async function runLog(root: string): Promise<Fields[]> {
  const log = (await readdir(runsDir(root))).find((name) => name.endsWith('.jsonl'))!;
  return (await readFile(join(runsDir(root), log), 'utf8'))
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Fields);
}

async function watchTwoPasses(
  t: TestContext,
  change: (root: string) => Promise<void>,
): Promise<{ code: number; readyLabels: string[]; records: Fields[] }> {
  const root = await configuredRoot(t, { labels: { ready: 'status:first' } });
  const readyLabels: string[] = [];
  vi.spyOn(PORTS, 'openIssues').mockImplementation(async (_repo, _limit, required) => {
    if (required[0] !== 'status:needs-human') {
      readyLabels.push(required[0]!);
    }
    return [];
  });
  let waits = 0;
  let stopped = false;
  const code = await runRepo(root, parseArgs(['start', '--watch', 'on']), {
    interrupts: {
      afterIssue: () => stopped,
      afterRound: () => false,
      sleep: async () => {
        waits += 1;
        if (waits === 1) {
          await change(root);
          readyLabels.length = 0;
          return true;
        }
        stopped = true;
        return false;
      },
    },
    watching: onOff(true),
    output: () => undefined,
  });
  return { code, readyLabels, records: await runLog(root) };
}

test('a user who changes the config of a watching run sees the next watch pass use the new ready label', async (t) => {
  const { readyLabels } = await watchTwoPasses(t, (root) =>
    writeConfig(root, { labels: { ready: 'status:second' } }),
  );
  expect([...new Set(readyLabels)]).toStrictEqual(['status:second']);
});

test('a user who makes the config invalid during a watching run sees a warning with the error in the run log and the next pass use the last valid config', async (t) => {
  const { code, readyLabels, records } = await watchTwoPasses(t, (root) =>
    writeFile(join(root, CONFIG_FILE), '{ oops'),
  );
  expect([...new Set(readyLabels)]).toStrictEqual(['status:first']);
  expect(records.some((record) => JSON.stringify(record).includes('is not valid JSON'))).toBe(true);
  expect(records.some((record) => record.kind === 'run.fail')).toBe(false);
  expect(code).toBe(0);
});

test('a user who starts a run with an invalid config sees the run stop with the error', async (t) => {
  const root = await configuredRoot(t, {});
  await writeFile(join(root, CONFIG_FILE), '{ oops');
  await expect(
    runRepo(root, parseArgs(['start', '--watch', 'off']), {
      interrupts: { afterIssue: () => false, afterRound: () => false, sleep: async () => false },
      watching: onOff(false),
      output: () => undefined,
    }),
  ).rejects.toThrow(/is not valid JSON/);
});

type Held = {
  claimed: number[];
  claimedAfterSecondEnded: Map<number, boolean>;
  release: (issue: number) => void;
  records: Fields[];
  ended: Promise<number>;
};

async function heldRun(
  t: TestContext,
  fields: Record<string, unknown>,
  work: (issue: number) => Promise<void> = async () => undefined,
): Promise<Held & { root: string }> {
  const root = await configuredRoot(t, fields);
  const issues = [1, 2, 3].map((number) => ({
    ...ISSUE,
    number,
    createdAt: `2026-01-0${number}T00:00:00Z`,
  }));
  vi.spyOn(PORTS, 'openIssues').mockImplementation(async () => [...issues]);
  const claimed: number[] = [];
  const claimedAfterSecondEnded = new Map<number, boolean>();
  const records: Fields[] = [];
  const releases = new Map<number, () => void>();
  let releaseAll = false;
  vi.spyOn(PORTS, 'openBlockers').mockImplementation(async (_repo, number) => {
    claimed.push(number);
    claimedAfterSecondEnded.set(number, ends(records, 2));
    if (!releaseAll) {
      await new Promise<void>((resolve) => releases.set(number, resolve));
    }
    await work(number);
    return ['#99'];
  });
  const ended = runRepo(root, parseArgs(['start', '--watch', 'off']), {
    interrupts: { afterIssue: () => false, afterRound: () => false, sleep: async () => false },
    watching: onOff(false),
    output: () => undefined,
    onEvent: (record) => records.push(record),
  });
  t.onTestFinished(async () => {
    releaseAll = true;
    for (const release of releases.values()) {
      release();
    }
    await ended;
  });
  return {
    root,
    claimed,
    claimedAfterSecondEnded,
    release: (issue) => releases.get(issue)!(),
    records,
    ended,
  };
}

function ends(records: Fields[], issue: number): boolean {
  return records.some((record) => record.kind === 'issue.skip' && record.issue === issue);
}

test(
  'a user who raises concurrency during a run sees later claims run two issues at once',
  { timeout: 60_000 },
  async (t) => {
    const run = await heldRun(t, { concurrency: 1 });
    await until(() => run.claimed.length === 1, 'the first claim');
    await writeConfig(run.root, { concurrency: 2 });
    run.release(1);
    await until(() => run.claimed.length === 3, 'two claims at once');
    expect(run.claimed).toStrictEqual([1, 2, 3]);
  },
);

test(
  'a user who lowers concurrency during a run sees no issue in progress stopped and no new claim until a slot is free under the new limit',
  { timeout: 60_000 },
  async (t) => {
    const run = await heldRun(t, { concurrency: 2 });
    await until(() => run.claimed.length === 2, 'the first two claims');
    await writeConfig(run.root, { concurrency: 1 });
    run.release(1);
    await until(() => ends(run.records, 1), 'the end of the first issue');
    run.release(2);
    await until(() => run.claimed.length === 3, 'the third claim');
    expect(run.claimedAfterSecondEnded.get(3)).toBe(true);
    run.release(3);
    expect(await run.ended).toBe(0);
    expect(run.records.some((record) => record.kind === 'issue.stop')).toBe(false);
  },
);

test(
  'a user who changes commandTimeoutMinutes during a run sees a command of the next claim cut off at the new limit and a command of the issue in progress at the old one',
  { timeout: 60_000 },
  async (t) => {
    const started: number[] = [];
    const cutOff: number[] = [];
    let slow = false;
    const held = await heldRun(t, { concurrency: 2, commandTimeoutMinutes: 5 }, async (issue) => {
      if (!slow) {
        return;
      }
      const command = run('sleep', ['600']);
      started.push(issue);
      if ((await command).timedOut) {
        cutOff.push(issue);
      }
    });
    await until(() => held.claimed.length === 2, 'the first two claims');
    await writeConfig(held.root, { concurrency: 2, commandTimeoutMinutes: 7 });
    held.release(2);
    await until(() => held.claimed.length === 3, 'the third claim');
    slow = true;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    t.onTestFinished(() => {
      vi.useRealTimers();
    });
    held.release(1);
    held.release(3);
    await vi.waitFor(() => expect(started).toHaveLength(2), { timeout: 30_000 });
    vi.advanceTimersByTime(5 * 60_000);
    await vi.waitFor(() => expect(cutOff).toStrictEqual([1]), { timeout: 30_000 });
    vi.advanceTimersByTime(2 * 60_000);
    await vi.waitFor(() => expect(cutOff).toStrictEqual([1, 3]), { timeout: 30_000 });
    vi.useRealTimers();
    await held.ended;
  },
);

async function twoHunts(
  t: TestContext,
  argv: string[],
): Promise<{ requests: AgentRequest[]; remotes: string[] }> {
  const fields = { huntCap: 1, huntSeverity: 'low', cli: 'pi', remote: 'origin' };
  const root = await configuredRoot(t, fields);
  const requests: AgentRequest[] = [];
  const remotes: string[] = [];
  vi.spyOn(PORTS, 'openIssues').mockResolvedValue([]);
  vi.spyOn(PORTS, 'ensureLabel').mockResolvedValue(undefined);
  vi.spyOn(PORTS, 'huntWorktree').mockImplementation(async (_repo, _base, remote) => {
    remotes.push(remote);
    return { path: root, commit: 'base' };
  });
  vi.spyOn(PORTS, 'discardChanges').mockResolvedValue(false);
  vi.spyOn(PORTS, 'runAgent').mockImplementation(async (_recorder, request) => {
    requests.push(request);
    return result('issue: https://github.com/acme/reread/issues/9');
  });
  const hunting = onOff(true);
  const watching = onOff(true);
  const records: Fields[] = [];
  let stopped = false;
  const ended = runRepo(root, parseArgs(['start', '--watch', 'on', '--hunt', 'on', ...argv]), {
    interrupts: {
      afterIssue: () => stopped,
      afterRound: () => false,
      sleep: (_ms, woken) =>
        new Promise((resolve) => {
          woken?.addEventListener('abort', () => resolve(false), { once: true });
        }),
    },
    hunting,
    watching,
    output: () => undefined,
    onEvent: (record) => records.push(record),
  });
  const end = async (): Promise<void> => {
    stopped = true;
    watching.set(false);
    await ended;
  };
  t.onTestFinished(end);
  await until(() => records.some((record) => record.kind === 'hunt.wait'), 'the first hunt');
  await writeConfig(root, { huntCap: 3, huntSeverity: 'high', cli: 'codex', remote: 'upstream' });
  hunting.set(false);
  hunting.set(true);
  await until(() => requests.length === 2, 'the second hunt');
  await end();
  return { requests, remotes };
}

test('a user who changes huntCap, huntSeverity, cli and remote during a run sees the next hunt use the new values and keep the old remote', async (t) => {
  const { requests, remotes } = await twoHunts(t, []);
  expect(requests[1]!.prompt).toContain('file up to 3 issues');
  expect(requests[1]!.prompt).toContain('File only high findings.');
  expect(requests[1]!.cli).toBe('codex');
  expect([...new Set(remotes)]).toStrictEqual(['origin']);
});

test('a user who starts a run with --cli and --hunt-severity keeps both after the config is reread', async (t) => {
  const { requests } = await twoHunts(t, ['--cli', 'claude', '--hunt-severity', 'medium']);
  expect(requests[1]!.prompt).toContain('file up to 3 issues');
  expect(requests[1]!.prompt).toContain('File only high and medium findings, not low ones.');
  expect(requests[1]!.cli).toBe('claude');
});

test('a user who changes commands.setup between hunts sees the next hunter use the new setup on the same base', async (t) => {
  const setup = (version: string) =>
    `mkdir -p node_modules && echo ${version} > node_modules/tool-version`;
  const root = await configuredRoot(t, {
    huntCap: 2,
    commands: { ...HARNESS_COMMANDS, setup: setup('old') },
  });
  await appendFile(join(root, '.git', 'info', 'exclude'), '\nnode_modules/\n');
  vi.spyOn(PORTS, 'openIssues').mockResolvedValue([]);
  vi.spyOn(PORTS, 'ensureLabel').mockResolvedValue(undefined);
  const versions: string[] = [];
  vi.spyOn(PORTS, 'runAgent').mockImplementation(async (_recorder, request) => {
    const installed = await readFile(join(request.cwd, 'node_modules', 'tool-version'), 'utf8');
    versions.push(installed.trim());
    return result('issue: https://github.com/acme/reread/issues/9');
  });
  const hunting = onOff(true);
  const watching = onOff(true);
  const records: Fields[] = [];
  const ended = runRepo(root, parseArgs(['start', '--watch', 'on', '--hunt', 'on']), {
    interrupts: {
      afterIssue: () => !watching.on(),
      afterRound: () => false,
      sleep: (_milliseconds, woken) =>
        new Promise((resolve) => {
          woken?.addEventListener('abort', () => resolve(false), { once: true });
        }),
    },
    hunting,
    watching,
    output: () => undefined,
    onEvent: (record) => records.push(record),
  });
  t.onTestFinished(async () => {
    watching.set(false);
    await ended;
  });
  await until(() => records.some((record) => record.kind === 'hunt.wait'), 'the first hunt');
  await setConfigValue(root, 'commands.setup', { kind: 'value', value: setup('new') });
  hunting.set(false);
  hunting.set(true);
  await until(() => versions.length === 2, 'the second hunt');
  expect(versions).toStrictEqual(['old', 'new']);
});

test(
  'a user who switches the CLI and the hunt severity of a watching run sees status report the config values before the switch and the switched values after later config changes',
  { timeout: 60_000 },
  async (t) => {
    const root = await configuredRoot(t, { cli: 'pi', huntSeverity: 'low' });
    let readyLabel: string | undefined;
    vi.spyOn(PORTS, 'openIssues').mockImplementation(async (_repo, _limit, required) => {
      if (required[0] !== 'status:needs-human') {
        readyLabel = required[0];
      }
      return [];
    });
    const dir = await tempDir('/tmp');
    const socketPath = join(dir, 'w.sock');
    const worker = (await startWorker({
      root,
      socketPath,
      lockPath: join(dir, 'w.lock'),
      version: '2.0.0',
      runRepo,
      registry: 'http://127.0.0.1:1/next-issue/latest',
    }))!;
    const client = await connect(t, socketPath);
    t.onTestFinished(async () => {
      client.send({ type: 'stop', root });
      await worker.closed;
    });
    const status = async (
      match: (progress: { cli?: string; huntSeverity?: string; nextLook?: string }) => boolean,
    ): Promise<{ cli?: string; huntSeverity?: string }> => {
      const observer = await connect(t, socketPath);
      const message = (await observer.next(
        (value) =>
          value.type === 'runs' && value.runs[root] !== undefined && match(value.runs[root]),
      )) as Extract<WorkerMessage, { type: 'runs' }>;
      await observer.close();
      const { cli, huntSeverity } = message.runs[root]!;
      return { cli, huntSeverity };
    };
    const passWith = async (fields: Record<string, unknown>, label: string) => {
      await writeConfig(root, { ...fields, labels: { ready: label } });
      client.send({ type: 'start', root, args: [] });
      await until(() => readyLabel === label, `a pass with ${label}`);
      return status((progress) => progress.nextLook !== undefined);
    };

    client.send({ type: 'start', root, args: ['--watch', 'on'] });
    await status((progress) => progress.nextLook !== undefined);
    expect(await passWith({ cli: 'codex', huntSeverity: 'high' }, 'status:second')).toStrictEqual({
      cli: 'codex',
      huntSeverity: 'high',
    });
    client.send({ type: 'start', root, args: ['--cli', 'claude'] });
    client.send({ type: 'hunt', root, on: false, severity: 'medium' });
    await status((progress) => progress.cli === 'claude' && progress.huntSeverity === 'medium');
    await status((progress) => progress.nextLook !== undefined);
    expect(await passWith({ cli: 'pi', huntSeverity: 'low' }, 'status:third')).toStrictEqual({
      cli: 'claude',
      huntSeverity: 'medium',
    });
  },
);
