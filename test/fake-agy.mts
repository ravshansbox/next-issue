import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CODING } from '../src/worker/agents.mts';
import { Recorder } from '../src/worker/observe.mts';
import { tempDir } from './temp-dir.mts';

export type AgyEvent = Record<string, unknown>;

export type AgyUsage = {
  input_tokens: number;
  output_tokens: number;
  thinking_tokens: number;
  cache_read_tokens: number;
  total_tokens: number;
};

export const AGY_CONVERSATION = '4b8b0cc7-aeb6-46d6-a8a8-7e33d11ff2a0';

export const AGY_USAGE: AgyUsage = {
  input_tokens: 9947,
  output_tokens: 809,
  thinking_tokens: 807,
  cache_read_tokens: 24991,
  total_tokens: 10756,
};

export function init(): AgyEvent {
  return { event: 'init', conversation_id: AGY_CONVERSATION, init: { cwd: '.', tools: [] } };
}

function step(fields: Record<string, unknown>): AgyEvent {
  return { event: 'step_update', step_update: { conversation_id: AGY_CONVERSATION, ...fields } };
}

export function tool(
  index: number,
  name: string,
  parameters: Record<string, string>,
  ending: 'DONE' | 'ERROR' = 'DONE',
): AgyEvent[] {
  const info = { name, parameters };
  const fields = { step_index: index, step_type: 'tool', tool_name: name };
  return [
    step({ ...fields, state: 'ACTIVE', tool_info: info }),
    step({ ...fields, state: 'ACTIVE', tool_info: info }),
    step({
      ...fields,
      state: ending,
      tool_info:
        ending === 'ERROR'
          ? { ...info, error: { type: 'TOOL_ERROR', message: 'Permission denied' } }
          : { ...info, output: 'ok' },
    }),
  ];
}

export function response(index: number, text: string): AgyEvent[] {
  const fields = { step_index: index, step_type: 'agent_response' };
  return [
    step({ ...fields, state: 'ACTIVE', text_delta: text }),
    step({ ...fields, state: 'DONE', text_delta: '\n', usage: AGY_USAGE }),
  ];
}

export function result(status: string, fields: Record<string, unknown> = {}): AgyEvent {
  return {
    event: 'result',
    result: {
      conversation_id: AGY_CONVERSATION,
      status,
      response: '',
      num_turns: 1,
      usage: AGY_USAGE,
      ...fields,
    },
  };
}

const SCRIPT = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const calls = process.env.FAKE_AGY_CALLS;
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  fs.writeFileSync(path.join(calls, 'args.json'), JSON.stringify(process.argv.slice(2)));
  fs.writeFileSync(path.join(calls, 'stdin.txt'), input);
  const events = JSON.parse(fs.readFileSync(path.join(calls, 'events.json'), 'utf8'));
  let failed = false;
  for (const event of events) {
    process.stdout.write(JSON.stringify(event) + '\\n');
    if (event.event === 'result' && event.result.status !== 'SUCCESS') {
      failed = true;
    }
  }
  process.exitCode = failed ? 1 : 0;
});
`;

export async function fakeAgy(events: AgyEvent[]) {
  const root = await tempDir();
  const bin = join(root, '.bin');
  const calls = join(root, '.calls');
  await mkdir(bin);
  await mkdir(calls);
  await writeFile(join(bin, 'agy'), SCRIPT, { mode: 0o755 });
  await writeFile(join(calls, 'events.json'), JSON.stringify(events));
  return {
    root,
    recorder: await Recorder.create(root),
    request: {
      name: 'coder',
      cwd: root,
      prompt: 'hi\nthere',
      profile: CODING,
      cli: 'agy' as const,
      runtime: {
        env: { FAKE_AGY_CALLS: calls, PATH: `${bin}:${process.env.PATH}` },
      },
    },
    args: async () => JSON.parse(await readFile(join(calls, 'args.json'), 'utf8')) as string[],
    stdin: () => readFile(join(calls, 'stdin.txt'), 'utf8'),
  };
}
