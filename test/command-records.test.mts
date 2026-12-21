import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { recordCommands } from '../src/worker/command-records.mts';
import { run, withDefaultTimeout } from '../src/shared/exec.mts';
import { git, succeeds } from '../src/shared/git.mts';
import { Recorder } from '../src/worker/observe.mts';
import { repository } from './helpers.mts';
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
