import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { recordCommands } from '../src/worker/command-records.mts';
import { run, withDefaultTimeout } from '../src/shared/exec.mts';
import { git, succeeds } from '../src/shared/git.mts';
import { Recorder } from '../src/worker/observe.mts';
import { runAgent, CODING } from '../src/worker/agents.mts';
import { pendingIssueBatch } from '../src/worker/pending.mts';
import { hunter } from '../src/worker/hunt.mts';
import { repository } from './helpers.mts';
import { harness, SAVED } from './harness.mts';
import { logRecords } from './log-records.mts';
import type { Fields } from '../src/shared/render.mts';
import { tempDir } from './temp-dir.mts';

const NODE = process.execPath;

async function commands(target: Recorder): Promise<string[]> {
  return (await logRecords(target))
    .filter((record) => record.kind === 'command')
    .map((record) => String(record.cmd));
}

type Recorded = {
  commands: Fields[];
  console: string;
};

async function recorded(work: (root: string) => Promise<unknown>): Promise<Recorded> {
  const root = await repository();
  const shown: string[] = [];
  const recorder = await Recorder.create(root, undefined, undefined, (text) => shown.push(text));
  await recordCommands(recorder, () => work(root));
  const commands = (await logRecords(recorder)).filter((record) =>
    String(record.kind).startsWith('command'),
  );
  return { commands, console: shown.join('') };
}

test('two runs of nested repositories each log only the commands they ran', async () => {
  const outer = await tempDir();
  const inner = join(outer, 'inner');
  await mkdir(inner);
  const outerRecorder = await Recorder.create(outer);
  const innerRecorder = await Recorder.create(inner);
  await Promise.all([
    recordCommands(outerRecorder, async () => {
      await run(NODE, ['-e', '"outer-cwd"'], { cwd: outer });
      await run(NODE, ['-e', '"outer-none"']);
    }),
    recordCommands(innerRecorder, async () => {
      await run(NODE, ['-e', '"inner-cwd"'], { cwd: inner });
      await run(NODE, ['-e', '"inner-none"']);
    }),
  ]);
  expect(await commands(outerRecorder)).toStrictEqual([
    `${NODE} -e "outer-cwd"`,
    `${NODE} -e "outer-none"`,
  ]);
  expect(await commands(innerRecorder)).toStrictEqual([
    `${NODE} -e "inner-cwd"`,
    `${NODE} -e "inner-none"`,
  ]);
});

test('the worker records a git probe that answers no as a command and shows no failed command', async () => {
  const { commands, console } = await recorded(async (root) => {
    expect(await succeeds(root, ['branch', '-D', 'missing'])).toBe(false);
  });
  expect(commands.length).toBe(1);
  const [command] = commands;
  expect(command!.kind).toBe('command');
  expect(command!.cmd).toBe('git branch -D missing');
  expect(command!.code).toBe(1);
  expect(typeof command!.ms).toBe('number');
  expect(String(command!.stderr)).toMatch(/missing/);
  expect(console).toBe('');
});

test('the worker records a git probe that times out as a failed command and shows it', async () => {
  const { commands, console } = await recorded(async (root) => {
    const probe = (): Promise<boolean> => succeeds(root, ['-c', 'alias.wait=!sleep 30', 'wait']);
    expect(await withDefaultTimeout(100, probe)).toBe(false);
  });
  expect(commands.length).toBe(1);
  expect(commands[0]!.kind).toBe('command.fail');
  expect(commands[0]!.timedOut).toBe(true);
  expect(console).toMatch(/command\.fail cmd=git -c alias\.wait=!sleep 30 wait/);
});

test('the worker records a git probe that a signal kills as a failed command and shows it', async () => {
  const { commands, console } = await recorded(async (root) => {
    expect(await succeeds(root, ['-c', 'alias.die=!kill -9 $PPID', 'die'])).toBe(false);
  });
  expect(commands.length).toBe(1);
  expect(commands[0]!.kind).toBe('command.fail');
  expect(commands[0]!.timedOut).toBe(undefined);
  expect(console).toMatch(/command\.fail cmd=git -c alias\.die=!kill -9 \$PPID die/);
});

test('the worker records a git command that fails outside a probe as a failed command and shows it', async () => {
  const { commands, console } = await recorded(async (root) => {
    await expect(git(root, ['branch', '-D', 'missing'])).rejects.toThrow();
  });
  expect(commands.length).toBe(1);
  expect(commands[0]!.kind).toBe('command.fail');
  expect(commands[0]!.code).toBe(1);
  expect(String(commands[0]!.stderr)).toMatch(/missing/);
  expect(console).toMatch(/command\.fail cmd=git branch -D missing code=1/);
});

test('the worker records a command run while an issue is processed with that issue in the run log', async (t) => {
  const target = await harness(t);
  target.context.ports.openBlockers = async () => {
    await run(NODE, ['-e', '""'], { cwd: target.context.repo.root });
    throw new Error('blockers failed');
  };
  await recordCommands(target.context.recorder, async () => {
    await run(NODE, ['-e', '""'], { cwd: target.context.repo.root });
    await target.run();
  });
  const commands = (await logRecords(target.context.recorder)).filter(
    (record) => record.kind === 'command',
  );
  expect(commands.map((record) => record.issue)).toStrictEqual([undefined, 7]);
  expect(commands.every((record) => record.role === undefined)).toBeTruthy();
});

test('the worker records a command run while pending reads a saved issue with that issue in the run log', async (t) => {
  const target = await harness(t, { saved: SAVED, open: [] });
  const viewIssue = target.context.ports.viewIssue;
  target.context.ports.viewIssue = async (...args) => {
    await run(NODE, ['-e', '""'], { cwd: target.context.repo.root });
    return viewIssue(...args);
  };
  await recordCommands(target.context.recorder, () => pendingIssueBatch(target.context));
  const commands = (await logRecords(target.context.recorder)).filter(
    (record) => record.kind === 'command',
  );
  expect(commands.map((record) => record.issue)).toStrictEqual([7]);
  expect(commands[0]!.role).toBe(undefined);
});

test('the worker records a command run while the hunter reads a saved issue with that issue in the run log', async (t) => {
  const target = await harness(t, { saved: SAVED, open: [] });
  const viewIssue = target.context.ports.viewIssue;
  target.context.ports.viewIssue = async (...args) => {
    await run(NODE, ['-e', '""'], { cwd: target.context.repo.root });
    return viewIssue(...args);
  };
  await recordCommands(target.context.recorder, () =>
    hunter(target.context).ready(new Set(), new Set()),
  );
  const commands = (await logRecords(target.context.recorder)).filter(
    (record) => record.kind === 'command',
  );
  expect(commands.map((record) => record.issue)).toStrictEqual([7]);
  expect(commands[0]!.role).toBe(undefined);
});

test('the worker records a command run during an agent call with the agent role in the run log', async () => {
  const root = await tempDir();
  const recorder = await Recorder.create(root);
  const scoped = recorder.scope.bind(recorder);
  let command: Promise<unknown> | undefined;
  recorder.scope = (fields) => {
    const log = scoped(fields);
    if (fields.role !== undefined) {
      const event = log.event.bind(log);
      log.event = (kind, eventFields) => {
        event(kind, eventFields);
        command ??= run(NODE, ['-e', '""'], { cwd: root });
      };
    }
    return log;
  };
  await recordCommands(recorder, async () => {
    await runAgent(recorder, {
      name: 'coder',
      cwd: root,
      prompt: 'hi',
      profile: CODING,
      cli: 'claude',
      model: 'opus',
      runtime: { env: { PATH: join(root, 'empty') } },
    }).catch(() => undefined);
  });
  await command;
  const commands = (await logRecords(recorder)).filter((record) => record.kind === 'command');
  expect(commands.length).toBe(1);
  expect(commands[0]!.role).toBe('coder');
  expect(commands[0]!.issue).toBe(undefined);
});
