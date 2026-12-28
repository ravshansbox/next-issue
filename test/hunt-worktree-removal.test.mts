import { existsSync } from 'node:fs';
import { appendFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type TestContext, vi } from 'vitest';
import type { AgentRequest } from '../src/worker/agents.mts';
import { runsDir } from '../src/shared/state.mts';
import type { Progress, StopPoint } from '../src/shared/protocol.mts';
import { PORTS } from '../src/worker/ports.mts';
import { runRepo } from '../src/worker/run.mts';
import { startWorker } from '../src/worker/serve.mts';
import { git } from './clones.mts';
import { idleGh } from './fake-gh.mts';
import { result } from './harness.mts';
import { repository, until, writeConfig } from './helpers.mts';
import { tempDir } from './temp-dir.mts';
import { connect, versionCheck } from './worker-harness.mts';

const HUNT_PATHS = ['.worktrees/next-issue-hunt', '.worktrees/next-issue-hunt-2'];
const LEFTOVER_HUNT_PATH = '.worktrees/next-issue-hunt-3';
const OTHER_PATHS = [
  '.worktrees/42',
  '.worktrees/next-issue-42',
  '.claude/worktrees/next-issue-hunt',
];

async function worktrees(root: string): Promise<string[]> {
  return (await git(root, 'worktree', 'list', '--porcelain'))
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length))
    .filter((path) => path !== root)
    .map((path) => path.slice(root.length + 1))
    .sort();
}

function branches(root: string): Promise<string> {
  return git(root, 'branch', '--format=%(refname:short)');
}

function existing(root: string, paths: string[]): string[] {
  return paths.filter((path) => existsSync(join(root, path)));
}

async function hunting(t: TestContext, held?: 'hunter' | 'judge') {
  const root = await repository('git@github.com:acme/hunted.git');
  await writeConfig(root, {
    cli: 'pi',
    huntCap: 1,
    models: { hunter: ['one', 'two', 'judge'] },
  });
  await appendFile(join(root, '.git', 'info', 'exclude'), '\nnode_modules/\n');
  await git(root, 'commit', '-q', '--allow-empty', '-m', 'first');
  await git(root, 'worktree', 'add', '-q', '-b', '42', join(root, '.worktrees', '42'));
  for (const path of ['.worktrees/next-issue-42', '.claude/worktrees/next-issue-hunt']) {
    await git(root, 'worktree', 'add', '-q', '--detach', join(root, path));
  }
  await git(root, 'worktree', 'add', '-q', '--detach', join(root, LEFTOVER_HUNT_PATH));
  await idleGh(t);
  vi.spyOn(PORTS, 'openIssues').mockResolvedValue([]);
  vi.spyOn(PORTS, 'ensureLabel').mockResolvedValue(undefined);
  const agents: AgentRequest[] = [];
  const answered: string[] = [];
  let holding = false;
  let release = (): void => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.spyOn(PORTS, 'runAgent').mockImplementation(async (_recorder, request) => {
    agents.push(request);
    await mkdir(join(request.cwd, 'node_modules'), { recursive: true });
    await writeFile(join(request.cwd, 'node_modules', 'ignored.js'), 'ignored\n');
    await writeFile(join(request.cwd, 'scratch.txt'), 'scratch\n');
    if (request.name === held) {
      holding = true;
      await released;
    }
    answered.push(existsSync(request.cwd) ? request.name : `${request.name} lost its worktree`);
    return result(
      request.name === 'judge' ? '```json\n{"issues": []}\n```' : 'candidate: a crash on start',
    );
  });
  const dir = await tempDir('/tmp');
  const socketPath = join(dir, 'w.sock');
  const worker = (await startWorker({
    root,
    socketPath,
    lockPath: join(dir, 'w.lock'),
    version: '2.0.0',
    runRepo,
    versionCheck: versionCheck(0),
    registry: 'http://127.0.0.1:1/next-issue/latest',
  }))!;
  const client = await connect(t, socketPath);
  t.onTestFinished(async () => {
    release();
    client.send({ type: 'stop', root, after: 'now' });
    await worker.close();
  });
  const status = async (match: (progress: Progress) => boolean): Promise<void> => {
    const observer = await connect(t, socketPath);
    await observer.next(
      (value) => value.type === 'runs' && value.runs[root] !== undefined && match(value.runs[root]),
    );
    await observer.close();
  };
  const stop = async (after: StopPoint = 'issue'): Promise<void> => {
    client.send({ type: 'stop', root, after });
    await client.next((value) => value.type === 'stopping');
  };
  const startWatching = () =>
    client.send({
      type: 'start',
      root,
      args: ['--watch', 'on', '--hunt', 'on'],
    });
  return {
    root,
    client,
    worker,
    agents,
    answered,
    status,
    stop,
    startWatching,
    release: () => release(),
    working: () => until(() => holding, `the ${held} at work`),
    huntedOnce: async () => {
      await until(() => answered.includes('judge'), 'the judgement');
      await status((progress) => progress.nextLook !== undefined);
    },
  };
}

for (const after of ['issue', 'now'] satisfies StopPoint[]) {
  test(
    `a person who stops a hunting run after ${after} sees every hunt worktree gone and the other worktrees and branches kept`,
    { timeout: 60_000 },
    async (t) => {
      const run = await hunting(t);
      run.startWatching();
      await run.huntedOnce();
      expect(await worktrees(run.root)).toStrictEqual(
        [...OTHER_PATHS, ...HUNT_PATHS, LEFTOVER_HUNT_PATH].sort(),
      );
      const before = await branches(run.root);

      await run.stop(after);
      await run.worker.closed;

      expect(existing(run.root, [...HUNT_PATHS, LEFTOVER_HUNT_PATH])).toStrictEqual([]);
      expect(await worktrees(run.root)).toStrictEqual([...OTHER_PATHS].sort());
      expect(existing(run.root, OTHER_PATHS)).toStrictEqual(OTHER_PATHS);
      expect(await branches(run.root)).toBe(before);
    },
  );
}

test(
  'a person who stops a run with a locked hunt worktree sees it kept and logged, the other hunt worktrees gone and the run ended',
  { timeout: 60_000 },
  async (t) => {
    const run = await hunting(t);
    run.startWatching();
    await run.huntedOnce();
    const locked = join(run.root, HUNT_PATHS[0]!);
    await git(run.root, 'worktree', 'lock', locked);

    await run.stop();
    await run.worker.closed;

    expect(await worktrees(run.root)).toStrictEqual([...OTHER_PATHS, HUNT_PATHS[0]].sort());
    const log = (await readdir(runsDir(run.root))).find((name) => name.endsWith('.jsonl'))!;
    const records = (await readFile(join(runsDir(run.root), log), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records.filter((record) => record['kind'] === 'hunt.worktree.kept')).toStrictEqual([
      expect.objectContaining({ path: locked }),
    ]);
  },
);

for (const role of ['hunter', 'judge'] as const) {
  test(
    `a person who stops a run while the ${role} works sees the hunt worktrees kept until the ${role} ends and gone after the run`,
    { timeout: 60_000 },
    async (t) => {
      const run = await hunting(t, role);
      run.startWatching();
      await run.working();

      await run.stop();
      await run.status((progress) => progress.status === 'stopping');
      expect(existing(run.root, HUNT_PATHS)).toStrictEqual(HUNT_PATHS);
      run.release();
      await run.worker.closed;

      expect(run.answered.filter((name) => name.includes('lost'))).toStrictEqual([]);
      expect(await worktrees(run.root)).toStrictEqual([...OTHER_PATHS].sort());
    },
  );
}

test(
  'a person who cancels a stop with start sees the hunt worktrees kept when the run later ends by itself',
  { timeout: 60_000 },
  async (t) => {
    const run = await hunting(t, 'judge');
    run.startWatching();
    await run.working();

    await run.stop();
    await run.status((progress) => progress.status === 'stopping');
    run.client.send({
      type: 'start',
      root: run.root,
      args: [],
      cancelStop: true,
    });
    await run.status((progress) => progress.status === 'running');
    run.release();
    await run.huntedOnce();
    run.client.send({ type: 'watch', root: run.root, on: false });
    await run.worker.closed;

    expect(existing(run.root, HUNT_PATHS)).toStrictEqual(HUNT_PATHS);
  },
);

test(
  'a person whose hunting run stops for an upgrade restart keeps the hunt worktrees',
  { timeout: 60_000 },
  async (t) => {
    const run = await hunting(t);
    run.startWatching();
    await run.huntedOnce();

    run.client.send({ type: 'hello', version: '2.1.0' });
    await run.worker.closed;

    expect(await worktrees(run.root)).toStrictEqual(
      [...OTHER_PATHS, ...HUNT_PATHS, LEFTOVER_HUNT_PATH].sort(),
    );
  },
);

test(
  'a person whose --watch off run finishes by itself keeps the hunt worktree of an earlier run',
  { timeout: 60_000 },
  async (t) => {
    const run = await hunting(t);

    run.client.send({
      type: 'start',
      root: run.root,
      args: ['--watch', 'off'],
    });
    await run.worker.closed;

    expect(await worktrees(run.root)).toStrictEqual([...OTHER_PATHS, LEFTOVER_HUNT_PATH].sort());
  },
);
