import { AsyncLocalStorage } from 'node:async_hooks';
import { type ChildProcess, spawn } from 'node:child_process';
import { killTree, refuseWhenStopped, watch } from './children.mts';
import { deadline, elapsedMs, minutesToMs } from './durations.mts';
import { keepTail } from './text.mts';
import { worktreeEnv } from './worktree-env.mts';

export type RunResult = {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  killed: boolean;
};

export type RunOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  show?: boolean;
  timeoutMs?: number;
  tailChars?: number;
  question?: boolean;
  onStdout?: (chunk: string) => void;
};

export type CommandRecord = {
  command: string;
  args: string[];
  cwd?: string;
  code: number;
  ms: number;
  stderr: string;
  timedOut: boolean;
  answered: boolean;
};

let observer: ((record: CommandRecord) => void) | undefined;

const DEFAULT_TIMEOUT_MS = minutesToMs(10);

const defaultTimeout = new AsyncLocalStorage<number>();

const STDERR_TAIL = 200_000;

const DRAIN_MS = 200;

const TIMEOUT_GRACE_MS = 1_000;

let shownCommands = 0;

export function showingCommands(): boolean {
  return shownCommands > 0;
}

export function setCommandObserver(next: (record: CommandRecord) => void): void {
  observer = next;
}

export function withDefaultTimeout<T>(ms: number, body: () => Promise<T>): Promise<T> {
  return defaultTimeout.run(ms, body);
}

export function defaultCommandTimeoutMs(): number {
  return defaultTimeout.getStore() ?? DEFAULT_TIMEOUT_MS;
}

const GIT_DEFAULTS = ['-c', 'submodule.recurse=false'];

const USER_RECURSION = new Set(['fetch', 'push']);

function spawnChild(command: string, args: string[], options: RunOptions): ChildProcess {
  const recursionOff = command === 'git' && !USER_RECURSION.has(args[0] ?? '');
  return spawn(command, recursionOff ? [...GIT_DEFAULTS, ...args] : args, {
    cwd: options.cwd,
    env: worktreeEnv({ ...process.env, ...options.env }, options.cwd),
    detached: true,
    stdio: [
      options.input === undefined ? 'ignore' : 'pipe',
      options.show === true ? 2 : 'pipe',
      'pipe',
    ],
  });
}

function sendInput(child: ChildProcess, input: string | undefined): void {
  if (input === undefined) {
    return;
  }
  child.stdin?.on('error', () => undefined);
  child.stdin?.end(input);
}

type Output = {
  stdout: string;
  stderr: string;
};

function collect(child: ChildProcess, options: RunOptions): Output {
  const output = { stdout: '', stderr: '' };
  child.stdout?.setEncoding('utf8');
  child.stderr?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    options.onStdout?.(chunk);
    output.stdout = keepTail(output.stdout + chunk, options.tailChars);
  });
  const stderrLimit = options.tailChars ?? STDERR_TAIL;
  child.stderr?.on('data', (chunk: string) => {
    output.stderr = keepTail(output.stderr + chunk, stderrLimit);
  });
  return output;
}

function notify(
  command: string,
  args: string[],
  options: RunOptions,
  started: number,
  result: RunResult,
  exited: boolean,
): void {
  observer?.({
    command,
    args,
    cwd: options.cwd,
    code: result.code,
    ms: elapsedMs(started),
    stderr: succeeded(result) ? '' : result.stderr.trim(),
    timedOut: result.timedOut,
    answered: options.question === true && exited && !result.timedOut,
  });
}

export function run(command: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
  const started = Date.now();
  const limit = options.timeoutMs ?? defaultCommandTimeoutMs();
  return new Promise((resolve, reject) => {
    refuseWhenStopped();
    const child = spawnChild(command, args, options);
    const unwatch = watch(child.pid);
    const output = collect(child, options);
    const timer = deadline(limit, () => {
      killTree(child);
      drain = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        settle(null);
      }, TIMEOUT_GRACE_MS);
    });
    let done = false;
    let drain: NodeJS.Timeout | undefined;
    let shown = options.show === true;
    if (shown) {
      shownCommands += 1;
    }
    const release = (): void => {
      timer.clear();
      clearTimeout(drain);
      unwatch();
      if (shown) {
        shown = false;
        shownCommands -= 1;
      }
    };
    const settle = (code: number | null): void => {
      release();
      if (done) {
        return;
      }
      done = true;
      const killed = code === null;
      const result = { code: code ?? 1, ...output, timedOut: timer.timedOut(), killed };
      notify(command, args, options, started, result, code !== null);
      resolve(result);
    };
    child.on('error', (error) => {
      release();
      done = true;
      reject(error);
    });
    child.on('exit', (code) => {
      killTree(child);
      const finish = (): void => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        settle(code);
      };
      if (timer.timedOut()) {
        finish();
        return;
      }
      timer.clear();
      drain = setTimeout(() => setImmediate(finish), DRAIN_MS);
    });
    child.on('close', settle);
    sendInput(child, options.input);
  });
}

export function succeeded(result: { code: number }): boolean {
  return result.code === 0;
}

export function optionalFlag(enabled: boolean, flag: string): string[] {
  return enabled ? [flag] : [];
}

export function failedWith(commandLine: string, result: RunResult): string {
  return `${commandLine} failed with code ${result.code}: ${result.stderr.trim()}`;
}

export async function must(
  command: string,
  args: string[],
  options: RunOptions = {},
): Promise<string> {
  const result = await run(command, args, options);
  const commandLine = `${command} ${args.join(' ')}`;
  if (result.timedOut) {
    throw new Error(`${commandLine} did not finish in time.`);
  }
  if (!succeeded(result)) {
    throw new Error(failedWith(commandLine, result));
  }
  return result.stdout.trim();
}
