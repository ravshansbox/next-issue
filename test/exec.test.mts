import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type TestContext } from 'vitest';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  type RunChildren,
  runChildren,
  stopRunChildren,
  withRunChildren,
} from '../src/shared/children.mts';
import {
  type CommandRecord,
  must,
  run,
  setCommandObserver,
  withDefaultTimeout,
} from '../src/shared/exec.mts';
import { tempDir } from './temp-dir.mts';

const NODE = process.execPath;

function script(body: string): string[] {
  return ['-e', body];
}

async function gone(pid: number): Promise<boolean> {
  for (let left = 40; left > 0; left -= 1) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
        return true;
      }
    }
    await sleep(50);
  }
  process.kill(pid, 'SIGKILL');
  return false;
}

async function written(file: string): Promise<number> {
  for (let left = 100; left > 0; left -= 1) {
    const pid = Number(await readFile(file, 'utf8').catch(() => '0'));
    if (pid > 0) {
      return pid;
    }
    await sleep(50);
  }
  throw new Error('The child wrote no id.');
}

async function ready(file: string): Promise<void> {
  for (let left = 100; left > 0; left -= 1) {
    if ((await readFile(file, 'utf8').catch(() => '')) === 'ready\n') {
      return;
    }
    await sleep(50);
  }
  throw new Error('The child never got ready.');
}

async function readyOrKill(
  file: string,
  children: RunChildren,
  running: Promise<unknown>,
): Promise<void> {
  try {
    await ready(file);
  } catch (error) {
    for (const group of children.groups) {
      process.kill(-group, 'SIGKILL');
    }
    await running;
    throw error;
  }
}

test('a command that the worker runs gives its code, its output and its error output', async () => {
  const result = await run(
    NODE,
    script("process.stdout.write('out'); process.stderr.write('err'); process.exit(3)"),
  );
  expect(result.code).toBe(3);
  expect(result.stdout).toBe('out');
  expect(result.stderr).toBe('err');
  expect(result.timedOut).toBe(false);
});

test('a command that the worker runs gets the input the worker sends', async () => {
  const result = await run(NODE, script('process.stdin.pipe(process.stdout)'), { input: 'hello' });
  expect(result.stdout).toBe('hello');
  expect(result.code).toBe(0);
});

test('the worker kills a command that passes the time limit', async () => {
  const result = await run(NODE, script('setTimeout(() => {}, 10000)'), { timeoutMs: 100 });
  expect(result.timedOut).toBe(true);
  expect(result.code).not.toBe(0);
});

test('a user whose computer sleeps past the time limit of a command gets its output after it wakes', async () => {
  const exec = new URL('../src/shared/exec.mts', import.meta.url).href;
  const command = 'sleep 0.5; kill -STOP $PPID; sleep 4; kill -CONT $PPID; sleep 0.5; echo done';
  const inner = [
    `import { run } from ${JSON.stringify(exec)};`,
    `const result = await run("bash", ["-c", ${JSON.stringify(command)}], { timeoutMs: 3000 });`,
    `process.stdout.write(JSON.stringify(result));`,
  ].join('\n');
  const outer = await run(NODE, ['--input-type=module', '-e', inner]);
  expect(JSON.parse(outer.stdout)).toMatchObject({ code: 0, stdout: 'done\n', timedOut: false });
});

test('the worker settles a command that times out when the child never exits', async () => {
  const exec = new URL('../src/shared/exec.mts', import.meta.url).href;
  const inner = [
    `import { EventEmitter } from "node:events";`,
    `import childProcess from "node:child_process";`,
    `import { syncBuiltinESMExports } from "node:module";`,
    `import { run } from ${JSON.stringify(exec)};`,
    `childProcess.spawn = () => {`,
    `  const child = new EventEmitter();`,
    `  child.pid = undefined;`,
    `  child.kill = () => true;`,
    `  child.stdin = undefined;`,
    `  child.stdout = undefined;`,
    `  child.stderr = undefined;`,
    `  return child;`,
    `};`,
    `syncBuiltinESMExports();`,
    `const result = await run("fake", [], { timeoutMs: 50 });`,
    `process.stdout.write(JSON.stringify(result));`,
  ].join('\n');
  const outer = await run(NODE, ['--input-type=module', '-e', inner], { timeoutMs: 3000 });
  expect(outer.timedOut, outer.stderr).toBe(false);
  const result = JSON.parse(outer.stdout);
  expect(result.timedOut).toBe(true);
  expect(result.code).toBe(1);
});

test('the worker keeps the default time limit of each of two commands that start together', async () => {
  const sleeper = script('setTimeout(() => {}, 3000)');
  const [short, long] = await Promise.all([
    withDefaultTimeout(100, async () => {
      await sleep(50);
      return run(NODE, sleeper);
    }),
    withDefaultTimeout(60_000, async () => {
      await sleep(50);
      return run(NODE, sleeper);
    }),
  ]);
  expect(short.timedOut).toBe(true);
  expect(long.timedOut).toBe(false);
  expect(long.code).toBe(0);
});

test('the worker stops a command on the time limit even when a grandchild holds the output open', async () => {
  const started = Date.now();
  const result = await run('bash', ['-lc', 'sleep 30 & sleep 30'], { timeoutMs: 300 });
  expect(result.timedOut).toBe(true);
  expect(Date.now() - started < 10_000).toBeTruthy();
});

test('the worker settles a command that exits at once, leaving a background job on its output, with its own code and output', async () => {
  const started = Date.now();
  const result = await run('bash', ['-c', 'echo out; echo err >&2; sleep 5 & exit 4'], {
    timeoutMs: 3000,
  });
  expect(result.timedOut).toBe(false);
  expect(result.code).toBe(4);
  expect(result.stdout).toBe('out\n');
  expect(result.stderr).toBe('err\n');
  expect(Date.now() - started < 1500).toBeTruthy();
});

test('the worker settles a command that exits at once, leaving a setsid process on its output, before the time limit', async () => {
  const started = Date.now();
  const result = await run('bash', ['-c', 'echo out; setsid sleep 5 & exit 0'], {
    timeoutMs: 3000,
  });
  expect(result.timedOut).toBe(false);
  expect(result.code).toBe(0);
  expect(result.stdout).toBe('out\n');
  expect(Date.now() - started < 1500).toBeTruthy();
});

test('a user who stops a run now after its command exits, leaving a setsid process on its output, sees the step end before the time limit', async () => {
  const children = runChildren();
  const started = Date.now();
  const running = withRunChildren(children, () =>
    run('bash', ['-c', 'echo out; setsid sleep 30 & exit 0'], { timeoutMs: 60_000 }),
  );
  await sleep(50);
  stopRunChildren(children);
  const result = await running;
  expect(result.code).toBe(0);
  expect(result.timedOut).toBe(false);
  expect(result.stdout).toBe('out\n');
  expect(Date.now() - started < 1500).toBeTruthy();
});

const STOP_GRACE_MS = 1_000;

test(
  'a user who stops a run now with a 1-second grace while a command traps SIGINT and SIGTERM sees SIGTERM after 1 second, then SIGKILL, and the step end within about 2 seconds',
  { timeout: 30_000 },
  async () => {
    const dir = await tempDir();
    const file = join(dir, 'ready');
    const children = runChildren();
    const running = withRunChildren(children, () =>
      run(
        'bash',
        [
          '-c',
          `trap 'echo INT' INT; trap 'echo TERM' TERM; echo ready > ${file}; while :; do sleep 0.2; done`,
        ],
        {
          timeoutMs: 60_000,
        },
      ),
    );
    try {
      await readyOrKill(file, children, running);
      const started = Date.now();
      stopRunChildren(children, STOP_GRACE_MS);
      const result = await running;
      const elapsed = Date.now() - started;
      expect(result.stdout).toBe('INT\nTERM\n');
      expect(result.timedOut).toBe(false);
      expect(elapsed > 1_900 && elapsed < 3_000, `took ${elapsed} ms`).toBeTruthy();
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  },
);

test(
  'a user who stops a run now while a command exits on SIGINT sees no SIGTERM sent to its process group',
  { timeout: 30_000 },
  async () => {
    const dir = await tempDir();
    const file = join(dir, 'term');
    const readyFile = join(dir, 'ready');
    const children = runChildren();
    const running = withRunChildren(children, () =>
      run(
        'bash',
        [
          '-c',
          `(trap '' INT; trap 'echo TERM > ${file}' TERM; echo ready > ${readyFile}; sleep 1.2) >/dev/null 2>&1 & while :; do sleep 0.2; done`,
        ],
        { timeoutMs: 60_000 },
      ),
    );
    try {
      await readyOrKill(readyFile, children, running);
      stopRunChildren(children, STOP_GRACE_MS);
      await running;
      await sleep(1_500);
      expect(await readFile(file, 'utf8').catch(() => 'none')).toBe('none');
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  },
);

test('the worker kills a grandchild that outlives its parent on the time limit', async () => {
  const dir = await tempDir();
  const file = join(dir, 'pid');
  try {
    const result = await run('bash', ['-c', `sleep 30 & echo $! > ${file}; sleep 30`], {
      timeoutMs: 1000,
    });
    expect(result.timedOut).toBe(true);
    const pid = Number((await readFile(file, 'utf8')).trim());
    expect(pid > 0).toBeTruthy();
    expect(await gone(pid)).toBe(true);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test('the worker kills a background process that a command leaves behind when it exits', async () => {
  const dir = await tempDir();
  const file = join(dir, 'pid');
  try {
    const result = await run('bash', [
      '-c',
      `sleep 30 >/dev/null 2>&1 & echo $! > ${file}; exit 0`,
    ]);
    expect(result.code).toBe(0);
    const pid = Number((await readFile(file, 'utf8')).trim());
    expect(pid > 0).toBeTruthy();
    expect(await gone(pid)).toBe(true);
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

async function interrupted(t: TestContext): Promise<{
  worker: ChildProcess;
  pid: number;
  stopped: () => Promise<boolean>;
}> {
  const dir = await tempDir();
  const file = join(dir, 'pid');
  const agentFile = join(dir, 'agent');
  const exec = new URL('../src/shared/exec.mts', import.meta.url).href;
  const children = new URL('../src/shared/children.mts', import.meta.url).href;
  const inner = [
    `import { writeFileSync } from "node:fs";`,
    `import { run } from ${JSON.stringify(exec)};`,
    `import { onStop, stopChildren } from ${JSON.stringify(children)};`,
    `onStop(() => writeFileSync(${JSON.stringify(agentFile)}, "stopped"));`,
    'process.once("SIGINT", () => stopChildren("SIGINT"));',
    `await run("bash", ["-lc", "echo $$ > ${file}; sleep 30"]);`,
  ].join('\n');
  const worker = spawn(NODE, ['--input-type=module', '-e', inner], { stdio: 'ignore' });
  t.onTestFinished(async () => {
    worker.kill('SIGKILL');
    await rm(dir, { force: true, recursive: true });
  });
  const pid = await written(file);
  const stopped = async (): Promise<boolean> =>
    (await readFile(agentFile, 'utf8').catch(() => '')) === 'stopped';
  return { worker, pid, stopped };
}

test('a user who interrupts the worker while a command runs kills the command, stops every agent and ends the worker', async (t) => {
  const { worker, pid, stopped } = await interrupted(t);
  worker.kill('SIGINT');
  expect(await once(worker, 'exit')).toStrictEqual([null, 'SIGINT']);
  expect(await gone(pid)).toBe(true);
  expect(await stopped()).toBe(true);
});

test('the worker keeps only the tail of a long command output', async () => {
  const result = await run(NODE, script("process.stdout.write('a'.repeat(100))"), {
    tailChars: 10,
  });
  expect(result.stdout).toBe('a'.repeat(10));
});

test('the worker keeps only the tail of a long command error output', async () => {
  const result = await run(NODE, script("process.stderr.write('b'.repeat(100))"), {
    tailChars: 10,
  });
  expect(result.stderr).toBe('b'.repeat(10));
});

test('the worker reports a command that does not exist', async () => {
  await expect(run('next-issue-no-such-command', [])).rejects.toThrow(/ENOENT/);
});

test('the worker shows every command it runs to the observer', async () => {
  const seen: CommandRecord[] = [];
  setCommandObserver((record) => seen.push(record));
  try {
    await run(NODE, script('process.exit(0)'), { cwd: process.cwd() });
    await run(NODE, script("process.stderr.write(' bad \\n'); process.exit(2)"));
  } finally {
    setCommandObserver(() => undefined);
  }
  expect(seen.length).toBe(2);
  expect(seen[0]!.code).toBe(0);
  expect(seen[0]!.stderr).toBe('');
  expect(seen[0]!.timedOut).toBe(false);
  expect(seen[0]!.cwd).toBe(process.cwd());
  expect(seen[0]!.ms >= 0).toBeTruthy();
  expect(seen[1]!.code).toBe(2);
  expect(seen[1]!.stderr).toBe('bad');
});

test('the worker gets the trimmed output of a command that must pass, and throws on a code that is not zero', async () => {
  expect(await must(NODE, script("process.stdout.write(' text \\n')"))).toBe('text');
  await expect(must(NODE, script("process.stderr.write('why'); process.exit(4)"))).rejects.toThrow(
    /failed with code 4: why/,
  );
});

test('the worker reports a command that must pass and passes the time limit', async () => {
  await expect(
    must(NODE, script('setTimeout(() => {}, 10000)'), { timeoutMs: 100 }),
  ).rejects.toThrow(/did not finish in time/);
});

test('the worker shows the output of a command on the error stream when asked', async () => {
  const exec = new URL('../src/shared/exec.mts', import.meta.url).href;
  const inner = `import { run } from ${JSON.stringify(exec)}; await run(process.execPath, ["-e", "process.stdout.write('shown')"], { show: true });`;
  const result = await run(NODE, ['--input-type=module', '-e', inner]);
  expect(result.code).toBe(0);
  expect(result.stdout).toBe('');
  expect(result.stderr).toBe('shown');
});
