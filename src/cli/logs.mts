import { readFileSync, readdirSync, readlinkSync, writeSync } from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { type Sleeper, wakeableSleep } from '../shared/durations.mts';
import { hasCode } from '../shared/errors.mts';
import { listOrEmpty } from '../shared/files.mts';
import { render } from '../shared/render.mts';
import { runsDir } from '../shared/state.mts';

const POLL_MS = 200;

export async function newestRunLog(root: string): Promise<string | undefined> {
  const directory = runsDir(root);
  const names = await listOrEmpty(directory);
  const newest = names
    .filter((name) => name.endsWith('.jsonl'))
    .sort()
    .at(-1);
  return newest === undefined ? undefined : join(directory, newest);
}

function show(line: string): string {
  try {
    return render(JSON.parse(line) as Record<string, unknown>);
  } catch {
    return '';
  }
}

function completeLines(text: string, tail?: number): { shown: string[]; rest: string } {
  const lines = text.split('\n');
  const rest = lines.pop()!;
  const filled = lines.filter((line) => line.trim().length > 0);
  return { shown: tail === undefined ? filled : filled.slice(-tail), rest };
}

function fdFlags(pid: string, fd: string): number | undefined {
  try {
    const info = readFileSync(`/proc/${pid}/fdinfo/${fd}`, 'utf8');
    const match = /^flags:\s*([0-7]+)/m.exec(info);
    const digits = match?.[1];
    return digits === undefined ? undefined : Number.parseInt(digits, 8);
  } catch {
    return undefined;
  }
}

function pipeHasReader(link: string): boolean {
  for (const pid of readdirSync('/proc')) {
    if (!/^\d+$/.test(pid) || Number(pid) === process.pid) {
      continue;
    }
    let fds: string[];
    try {
      fds = readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      try {
        if (readlinkSync(`/proc/${pid}/fd/${fd}`) !== link) {
          continue;
        }
      } catch {
        continue;
      }
      const flags = fdFlags(pid, fd);
      if (flags !== undefined && (flags & 3) === 0) {
        return true;
      }
    }
  }
  return false;
}

function stdoutOpen(): boolean {
  try {
    writeSync(process.stdout.fd, '');
  } catch {
    return false;
  }
  if (process.platform !== 'linux') {
    return true;
  }
  try {
    const link = readlinkSync(`/proc/${process.pid}/fd/${process.stdout.fd}`);
    return !link.startsWith('pipe:[') || pipeHasReader(link);
  } catch {
    return true;
  }
}

async function printLines(lines: string[], print: (text: string) => Promise<void>): Promise<void> {
  if (lines.length > 0) {
    await print(lines.map(show).join(''));
  }
}

const CHUNK_BYTES = 64 * 1024;

async function readChunk(
  handle: FileHandle,
  position: number,
  decoder: StringDecoder,
): Promise<{ bytesRead: number; text: string; full: boolean }> {
  const buffer = Buffer.alloc(CHUNK_BYTES);
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
  const text = bytesRead > 0 ? decoder.write(buffer.subarray(0, bytesRead)) : '';
  return { bytesRead, text, full: bytesRead === buffer.length };
}

type Stopper = { readonly stopped: boolean; stop: () => void; pause: () => Promise<void> };

export function stopper(interval = POLL_MS): Stopper {
  let stopped = false;
  const sleeper: Sleeper = {};
  return {
    get stopped() {
      return stopped;
    },
    stop() {
      stopped = true;
      sleeper.wake?.();
    },
    async pause() {
      await wakeableSleep(sleeper, interval, stopped);
    },
  };
}

export function listenForStop(stop: () => void): () => void {
  process.on('SIGINT', stop);
  process.stdout.on('error', stop);
  return () => {
    process.off('SIGINT', stop);
    process.stdout.off('error', stop);
  };
}

export async function followLog(
  root: string,
  start: string,
  options: { tail?: number },
  print: (text: string) => Promise<void>,
): Promise<number> {
  let file = start;
  let handle = await open(file, 'r');
  const control = stopper();
  const unlisten = listenForStop(control.stop);
  let decoder = new StringDecoder('utf8');
  let position = 0;
  let rest = '';
  let first = true;
  try {
    while (!control.stopped) {
      const newest = await newestRunLog(root);
      const chunk = await readChunk(handle, position, decoder);
      position += chunk.bytesRead;
      rest += chunk.text;
      if (chunk.full) {
        continue;
      }
      const complete = completeLines(rest, first ? options.tail : undefined);
      rest = complete.rest;
      first = false;
      await printLines(complete.shown, print);
      if (!stdoutOpen()) {
        control.stop();
      }
      if (control.stopped) {
        break;
      }
      if (newest !== undefined && newest > file) {
        const next = await open(newest, 'r');
        await handle.close();
        handle = next;
        file = newest;
        decoder = new StringDecoder('utf8');
        position = 0;
        rest = '';
        await print(`— new run: ${basename(file)} —\n`);
        continue;
      }
      await control.pause();
    }
  } catch (error) {
    if (!control.stopped && !hasCode(error, 'EPIPE')) {
      throw error;
    }
  } finally {
    unlisten();
    await handle.close();
  }
  return 0;
}
