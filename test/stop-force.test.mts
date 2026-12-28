import { execFile } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test, vi, type TestContext } from 'vitest';
import { onStop } from '../src/shared/children.mts';
import { workerPaths } from '../src/shared/worker-paths.mts';
import { type AgentRequest, runAgent } from '../src/worker/agents.mts';
import type { Recorder } from '../src/worker/observe.mts';
import { processIssue } from '../src/worker/pipeline.mts';
import type { RunControls } from '../src/worker/run.mts';
import { type RunRepo, startWorker } from '../src/worker/serve.mts';
import { fakeClaude, fakeClaudeForPi, type Reply, text, toolUse } from './fake-claude.mts';
import { command, fakeOpenAi, text as codexText } from './fake-openai.mts';
import { type Harness, harness, ISSUE, type Plan } from './harness.mts';
import { repository, sleep, until } from './helpers.mts';
import { connect, versionCheck } from './worker-harness.mts';

const CLI = new URL('../src/cli.mts', import.meta.url).pathname;
const STOPPED = 'The run stopped.';

async function cli(root: string, ...argv: string[]): Promise<string> {
  const { stdout } = await promisify(execFile)(process.execPath, [CLI, ...argv], { cwd: root });
  return stdout;
}

async function goingRun(
  t: TestContext,
  root: string,
  runRepo: RunRepo,
  release = () => {},
  close = async () => {},
) {
  const { socketPath, lockPath } = workerPaths(root);
  const worker = (await startWorker({
    root,
    socketPath,
    lockPath,
    version: '2.0.0',
    runRepo,
    versionCheck: versionCheck(0),
    registry: 'http://127.0.0.1:1/next-issue/latest',
  }))!;
  const client = await connect(t, socketPath);
  t.onTestFinished(async () => {
    release();
    client.send({ type: 'stop', root, after: 'now' });
    await Promise.race([client.next((value) => value.type === 'stopping'), worker.closed]).catch(
      () => undefined,
    );
    await worker.close();
    await close();
  });
  client.send({ type: 'start', root });
  return { worker };
}

type Agent = {
  recorder: Recorder;
  request: AgentRequest;
  bodies: string[];
  cwd: string;
  close: () => Promise<void>;
};

type Call = { name: string; script: string };

function call(name: string): Call {
  return {
    name,
    script: `echo $$ > ${name}.pid; while [ ! -e ${name}.release ]; do sleep 0.1; done; echo done > ${name}.finished`,
  };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const slow = () => text('word '.repeat(3000), 20);

const CLIENTS = {
  pi: async (calls: Call[]): Promise<Agent> => {
    const replies: Reply[] =
      calls.length === 0
        ? [slow()]
        : [
            {
              content: calls.flatMap(
                ({ script }) =>
                  (toolUse('bash', { command: script }) as Extract<Reply, { content: unknown }>)
                    .content,
              ),
            },
            slow(),
          ];
    const fake = await fakeClaudeForPi(replies);
    return { ...fake, cwd: fake.request.cwd };
  },
  claude: async (calls: Call[]): Promise<Agent> => {
    const fake = await fakeClaude([
      ...calls.map(({ script }) => toolUse('Bash', { command: script })),
      slow(),
    ]);
    return { ...fake, cwd: fake.request.cwd };
  },
  codex: async (calls: Call[]): Promise<Agent> => {
    const fake = await fakeOpenAi([
      ...calls.map(({ script }) => command(script)),
      codexText('word '.repeat(3000), 20),
    ]);
    return { ...fake, cwd: fake.request.cwd };
  },
};

async function running(t: TestContext, name: keyof typeof CLIENTS, calls: Call[]) {
  const agent = await CLIENTS[name](calls);
  const root = await repository();
  const path = (file: string): string => join(agent.cwd, file);
  const outcomes: string[] = [];
  let controls: RunControls | undefined;
  let another = (): void => undefined;
  const asked = new Promise<void>((resolve) => {
    another = resolve;
  });
  const later: string[] = [];
  const end = (list: string[]) =>
    runAgent(agent.recorder, agent.request).then(
      () => void list.push('finished'),
      (error: unknown) => void list.push((error as Error).message),
    );
  const release = (...names: string[]): void => {
    for (const each of names) {
      writeFileSync(path(`${each}.release`), '');
    }
  };
  const pids = (): number[] =>
    calls.map(({ name: each }) => Number(readFileSync(path(`${each}.pid`), 'utf8')));
  await goingRun(
    t,
    root,
    async (_root, _args, given) => {
      controls = given;
      await Promise.all([end(outcomes), asked.then(() => end(later))]);
      return 0;
    },
    () => {
      another();
      release(...calls.map(({ name: each }) => each));
    },
    agent.close,
  );
  t.onTestFinished(() => {
    for (const each of calls) {
      if (existsSync(path(`${each.name}.pid`))) {
        const pid = Number(readFileSync(path(`${each.name}.pid`), 'utf8'));
        if (pid > 0 && alive(pid)) {
          process.kill(pid, 'SIGKILL');
        }
      }
    }
  });
  await until(
    () =>
      calls.length === 0
        ? agent.bodies.length > 0
        : calls.every(
            ({ name: each }) =>
              existsSync(path(`${each}.pid`)) &&
              readFileSync(path(`${each}.pid`), 'utf8').endsWith('\n'),
          ),
    `the ${name} agent at work`,
  );
  return {
    root,
    agent,
    outcomes,
    later,
    release,
    pids,
    claimsNothing: () => controls!.interrupts.afterIssue(),
    startAnother: () => another(),
    finished: (each: string) => existsSync(path(`${each}.finished`)),
    ended: () => until(() => outcomes.length > 0, `the ${name} agent to end`),
  };
}

for (const name of ['pi', 'claude', 'codex'] as const) {
  test(`a user who runs stop --force while a ${name} agent runs no tool call gets the agent stopped at once and no new claim`, async (t) => {
    const run = await running(t, name, []);
    const output = await cli(run.root, 'stop', '--force');
    await run.ended();
    expect(run.outcomes).toStrictEqual([STOPPED]);
    expect(run.claimsNothing()).toBe(true);
    expect(output).toMatch(/60 seconds/);
    expect(output).toMatch(/again/);
    expect(output).toMatch(/uncommitted/);
    expect(output).not.toMatch(/nobody watches/i);
  });

  test(`a user who runs stop --force while a ${name} agent runs a tool call sees the call finish, then the agent stopped and no new agent started`, async (t) => {
    const run = await running(t, name, [call('first')]);
    await cli(run.root, 'stop', '--force');
    const asked = run.agent.bodies.length;
    run.startAnother();
    await until(() => run.later.length > 0, 'the answer to a new agent');
    expect(run.later).toStrictEqual([STOPPED]);
    expect(run.agent.bodies.length).toBe(asked);
    expect(run.outcomes).toStrictEqual([]);
    run.release('first');
    await run.ended();
    expect(run.outcomes).toStrictEqual([STOPPED]);
    expect(run.finished('first')).toBe(true);
  });
}

test('a user who runs stop --force while a pi agent runs two tool calls sees both finish before the agent is stopped', async (t) => {
  const run = await running(t, 'pi', [call('first'), call('second')]);
  await cli(run.root, 'stop', '--force');
  run.release('first');
  await until(() => run.finished('first'), 'the first call to finish');
  await sleep(1_000);
  expect(run.outcomes).toStrictEqual([]);
  expect(alive(run.pids()[1]!)).toBe(true);
  run.release('second');
  await run.ended();
  expect(run.outcomes).toStrictEqual([STOPPED]);
  expect(run.finished('second')).toBe(true);
});

test('a user who runs stop --force twice while a tool call runs gets the agent and its command stopped at once', async (t) => {
  const run = await running(t, 'pi', [call('first')]);
  await cli(run.root, 'stop', '--force');
  await cli(run.root, 'stop', '--force');
  await run.ended();
  expect(run.outcomes).toStrictEqual([STOPPED]);
  await until(() => !alive(run.pids()[0]!), 'the command to end');
  expect(run.finished('first')).toBe(false);
});

test('a user whose tool call still runs 60 seconds after stop --force gets the agent and its command stopped', async (t) => {
  const run = await running(t, 'pi', [call('first')]);
  t.onTestFinished(() => {
    vi.useRealTimers();
  });
  vi.useFakeTimers({ shouldAdvanceTime: true });
  await cli(run.root, 'stop', '--force');
  await vi.advanceTimersByTimeAsync(45_000);
  await sleep(500);
  expect(run.outcomes).toStrictEqual([]);
  expect(alive(run.pids()[0]!)).toBe(true);
  await vi.advanceTimersByTimeAsync(20_000);
  await run.ended();
  expect(run.outcomes).toStrictEqual([STOPPED]);
  await until(() => !alive(run.pids()[0]!), 'the command to end');
  expect(run.finished('first')).toBe(false);
});

test('a user who runs stop --force after a plain stop gets the running agent stopped without waiting for its issue', async (t) => {
  const run = await running(t, 'pi', []);
  await cli(run.root, 'stop');
  expect(run.outcomes).toStrictEqual([]);
  const output = await cli(run.root, 'stop', '--force');
  await run.ended();
  expect(run.outcomes).toStrictEqual([STOPPED]);
  expect(output).toMatch(/60 seconds/);
});

test('a user who runs stop --force with no going run gets the same answer as from stop', async () => {
  const root = await repository();
  expect(await cli(root, 'stop', '--force')).toBe(await cli(root, 'stop'));
});

type Landed = {
  stage: string;
  plan: Plan;
  resume?: Plan;
  watched?: boolean;
  hold: (target: Harness, held: () => Promise<never>) => void;
};

const LANDED: Landed[] = [
  {
    stage: 'waits for its checks',
    plan: {},
    resume: { baseMoved: true },
    hold: (target, held) => {
      target.context.ports.waitForCiChecks = held;
    },
  },
  {
    stage: 'is being repaired',
    plan: { baseChecks: ['fail'] },
    resume: { baseMoved: true, baseChecks: ['fail', 'pass'] },
    hold: (target, held) => {
      const runner = target.context.ports.runAgent;
      target.context.ports.runAgent = (recorder, request) =>
        request.name === 'fixer' ? held() : runner(recorder, request);
    },
  },
  {
    stage: 'is being reverted',
    plan: { baseChecks: ['fail'], config: { maxCiFixes: 0 } },
    hold: (target, held) => {
      target.context.ports.revertOnBase = held;
    },
  },
  {
    stage: 'has its revert still being completed',
    plan: { baseChecks: ['fail'], config: { maxCiFixes: 0 } },
    hold: (target, held) => {
      const revert = target.context.ports.revertOnBase;
      target.context.ports.revertOnBase = (cwd, request) => {
        target.context.ports.fastForwardBase = held;
        return revert(cwd, request);
      };
    },
  },
  {
    stage: 'has passed its checks and the issue is being closed',
    plan: {},
    watched: true,
    hold: (target, held) => {
      target.context.ports.closeIssue = held;
    },
  },
];

for (const { stage, plan, resume, watched, hold } of LANDED) {
  const warned =
    watched === true ? 'gets no warning' : 'is warned that nobody watches it until the next start';
  test(`a user who runs stop --force while a landed commit of an issue ${stage} ${warned}`, async (t) => {
    const root = await repository();
    let controls: RunControls | undefined;
    const target = await harness(t, {
      ...plan,
      root,
      onEvent: (record) => controls?.onEvent?.(record),
    });
    let holding = false;
    let abandon = (): void => undefined;
    hold(
      target,
      () =>
        new Promise<never>((_resolve, reject) => {
          abandon = () => reject(new Error(STOPPED));
          onStop(abandon);
          holding = true;
        }),
    );
    let outcome: string | undefined;
    const { worker } = await goingRun(
      t,
      root,
      async (_root, _args, given) => {
        controls = given;
        outcome = (await processIssue(target.context, ISSUE)).outcome;
        return 0;
      },
      () => abandon(),
    );
    await until(() => holding, `the landed commit that ${stage}`);
    const output = await cli(root, 'stop', '--force');
    await worker.closed;
    expect(outcome).toBe('stopped');
    if (watched === true) {
      expect(output).not.toMatch(/nobody watches/i);
    } else {
      expect(output).toMatch(/#7\b/);
      expect(output).toMatch(/nobody watches/i);
      expect(output).toMatch(/next `?start`?/);
    }
    if (resume !== undefined) {
      const next = await harness(t, {
        ...resume,
        root,
        issue: { ...ISSUE, labels: ['status:in-review'] },
      });
      expect((await next.run()).outcome).toBe('done');
    }
  });
}
