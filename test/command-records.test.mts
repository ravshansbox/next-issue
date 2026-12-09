import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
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
  assert.deepEqual(await commands(outerRecorder), [
    `${NODE} -e "outer-cwd"`,
    `${NODE} -e "outer-none"`,
  ]);
  assert.deepEqual(await commands(innerRecorder), [
    `${NODE} -e "inner-cwd"`,
    `${NODE} -e "inner-none"`,
  ]);
});

test('the worker records a git probe that answers no as a command and shows no failed command', async () => {
  const { commands, console } = await recorded(async (root) => {
    assert.equal(await succeeds(root, ['branch', '-D', 'missing']), false);
  });
  assert.equal(commands.length, 1);
  const [command] = commands;
  assert.equal(command!.kind, 'command');
  assert.equal(command!.cmd, 'git branch -D missing');
  assert.equal(command!.code, 1);
  assert.equal(typeof command!.ms, 'number');
  assert.match(String(command!.stderr), /missing/);
  assert.equal(console, '');
});

test('the worker records a git probe that times out as a failed command and shows it', async () => {
  const { commands, console } = await recorded(async (root) => {
    const probe = (): Promise<boolean> => succeeds(root, ['-c', 'alias.wait=!sleep 30', 'wait']);
    assert.equal(await withDefaultTimeout(100, probe), false);
  });
  assert.equal(commands.length, 1);
  assert.equal(commands[0]!.kind, 'command.fail');
  assert.equal(commands[0]!.timedOut, true);
  assert.match(console, /command\.fail cmd=git -c alias\.wait=!sleep 30 wait/);
});

test('the worker records a git probe that a signal kills as a failed command and shows it', async () => {
  const { commands, console } = await recorded(async (root) => {
    assert.equal(await succeeds(root, ['-c', 'alias.die=!kill -9 $PPID', 'die']), false);
  });
  assert.equal(commands.length, 1);
  assert.equal(commands[0]!.kind, 'command.fail');
  assert.equal(commands[0]!.timedOut, undefined);
  assert.match(console, /command\.fail cmd=git -c alias\.die=!kill -9 \$PPID die/);
});

test('the worker records a git command that fails outside a probe as a failed command and shows it', async () => {
  const { commands, console } = await recorded(async (root) => {
    await assert.rejects(git(root, ['branch', '-D', 'missing']));
  });
  assert.equal(commands.length, 1);
  assert.equal(commands[0]!.kind, 'command.fail');
  assert.equal(commands[0]!.code, 1);
  assert.match(String(commands[0]!.stderr), /missing/);
  assert.match(console, /command\.fail cmd=git branch -D missing code=1/);
});
