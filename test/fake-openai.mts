import { mkdir, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { must } from '../src/shared/exec.mts';
import { CODING } from '../src/worker/agents.mts';
import { Recorder } from '../src/worker/observe.mts';
import { sleep } from './helpers.mts';
import { tempDir } from './temp-dir.mts';

export type Reply =
  | { text: string; delayMs?: number }
  | { command: string }
  | { error: string }
  | { dropped: true };

export const CODEX_DEFAULT_MODEL = 'gpt-test';

export function text(value: string, delayMs?: number): Reply {
  return { text: value, ...(delayMs === undefined ? {} : { delayMs }) };
}

export function command(value: string): Reply {
  return { command: value };
}

export const DROPPED: Reply = { dropped: true };

let calls = 0;

function outputItem(reply: Reply): Record<string, unknown> {
  calls += 1;
  if ('command' in reply) {
    return {
      type: 'function_call',
      call_id: `call_${calls}`,
      name: 'exec_command',
      arguments: JSON.stringify({ cmd: reply.command }),
    };
  }
  return {
    type: 'message',
    role: 'assistant',
    id: `msg_${calls}`,
    content: [{ type: 'output_text', text: 'text' in reply ? reply.text : '' }],
  };
}

async function stream(response: ServerResponse, reply: Reply): Promise<void> {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (data: Record<string, unknown>): void => {
    response.write(`event: ${String(data.type)}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const id = `resp_${Math.random()}`;
  send({ type: 'response.created', response: { id } });
  if ('dropped' in reply) {
    response.end();
    return;
  }
  if ('text' in reply && reply.delayMs !== undefined) {
    for (const word of reply.text.split(/(?<= )/)) {
      if (response.destroyed) {
        return;
      }
      send({ type: 'response.output_text.delta', delta: word });
      await sleep(reply.delayMs);
    }
  }
  send({ type: 'response.output_item.done', item: outputItem(reply) });
  send({
    type: 'response.completed',
    response: {
      id,
      usage: {
        input_tokens: 7,
        input_tokens_details: { cached_tokens: 2 },
        output_tokens: 5,
        output_tokens_details: { reasoning_tokens: 1 },
        total_tokens: 12,
      },
    },
  });
  response.end();
}

export async function fakeOpenAi(steps: Reply[]) {
  const root = await tempDir();
  await must('git', ['init', '-q'], { cwd: root });
  const codexHome = join(root, '.codex-home');
  await mkdir(codexHome);
  const bodies: string[] = [];
  let unexpected = 0;
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => {
      body += chunk.toString();
    });
    request.on('end', () => {
      if (request.url !== '/v1/responses') {
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end('{}');
        return;
      }
      bodies.push(body);
      const reply = steps.shift();
      if (reply === undefined) {
        unexpected += 1;
      }
      const next = reply ?? { error: 'unexpected agent call' };
      if ('error' in next) {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({ error: { type: 'invalid_request_error', message: next.error } }),
        );
        return;
      }
      void stream(response, next);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await writeFile(
    join(codexHome, 'config.toml'),
    [
      'model_provider = "fake"',
      `model = "${CODEX_DEFAULT_MODEL}"`,
      '',
      '[model_providers.fake]',
      'name = "fake"',
      `base_url = "http://127.0.0.1:${port}/v1"`,
      'env_key = "FAKE_OPENAI_API_KEY"',
      'wire_api = "responses"',
      'stream_max_retries = 1',
      '',
    ].join('\n'),
  );
  return {
    root,
    codexHome,
    bodies,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (unexpected > 0) {
        throw new Error(`The fake OpenAI API got ${unexpected} unexpected agent call(s).`);
      }
    },
    recorder: await Recorder.create(root),
    request: {
      name: 'coder',
      cwd: root,
      prompt: 'hi',
      profile: CODING,
      cli: 'codex' as const,
      runtime: {
        env: { CODEX_HOME: codexHome, FAKE_OPENAI_API_KEY: 'test' },
      },
    },
  };
}
