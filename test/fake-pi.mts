import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CODING } from '../src/worker/agents.mts';
import { Recorder } from '../src/worker/observe.mts';
import { tempDir } from './temp-dir.mts';

export type PiEvent = Record<string, unknown>;

const USAGE = { input: 7, output: 5, cacheRead: 2, cacheWrite: 1, totalTokens: 15 };

export function piSession(id = 'pi-session-1'): PiEvent {
  return { type: 'session', version: 3, id, timestamp: '2026-12-13T00:00:00.000Z', cwd: '/' };
}

export function piTool(id: string, name: string, args: Record<string, unknown>, isError = false) {
  return [
    { type: 'tool_execution_start', toolCallId: id, toolName: name, args },
    {
      type: 'tool_execution_end',
      toolCallId: id,
      toolName: name,
      result: { content: [{ type: 'text', text: 'out' }], details: {} },
      isError,
    },
  ];
}

export function piUser(text: string): PiEvent {
  return { type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } };
}

export function piAssistant(
  text: string,
  stopReason = 'stop',
  errorMessage?: string,
  model = 'pi-test-model',
): PiEvent {
  return {
    type: 'message_end',
    message: {
      role: 'assistant',
      content: text === '' ? [] : [{ type: 'text', text }],
      api: 'test',
      provider: 'test',
      model,
      usage: USAGE,
      stopReason,
      ...(errorMessage === undefined ? {} : { errorMessage }),
      timestamp: 0,
    },
  };
}

export const PI_SETTLED: PiEvent = { type: 'agent_settled' };

export async function fakePi(
  events: PiEvent[],
  options: { exitCode?: number; hangMs?: number } = {},
) {
  const root = await tempDir();
  const bin = join(root, 'bin');
  const record = join(root, 'pi-call.json');
  await writeFile(
    join(root, 'events.jsonl'),
    events.map((event) => `${JSON.stringify(event)}\n`).join(''),
  );
  await mkdir(bin);
  await writeFile(
    join(bin, 'pi'),
    `#!/usr/bin/env node
const { readFileSync, writeFileSync } = require('node:fs');
let stdin = '';
process.stdin.on('data', (chunk) => (stdin += chunk));
process.stdin.on('end', () => {
  writeFileSync(${JSON.stringify(record)}, JSON.stringify({ args: process.argv.slice(2), stdin, pid: process.pid }));
  process.stdout.write(readFileSync(${JSON.stringify(join(root, 'events.jsonl'))}, 'utf8'));
  setTimeout(() => process.exit(${options.exitCode ?? 0}), ${options.hangMs ?? 0});
});
`,
    { mode: 0o755 },
  );
  return {
    root,
    bin,
    call: async (): Promise<{ args: string[]; stdin: string; pid: number }> =>
      JSON.parse(await readFile(record, 'utf8')),
    recorder: await Recorder.create(root),
    request: {
      name: 'coder',
      cwd: root,
      prompt: 'hi',
      profile: CODING,
      agent: 'pi' as const,
      runtime: { env: { PATH: `${bin}:${process.env.PATH}` } },
    },
  };
}
