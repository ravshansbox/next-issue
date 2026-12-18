import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { passesWithTime, REVIEWING, runAgent } from '../src/worker/agents.mts';
import {
  AGY_CONVERSATION,
  type AgyEvent,
  fakeAgy,
  init,
  response,
  result,
  tool,
} from './fake-agy.mts';
import { logRecords } from './log-records.mts';

const DONE: AgyEvent[] = [init(), ...response(1, 'done'), result('SUCCESS', { response: 'done' })];

async function failureOf(pending: Promise<unknown>): Promise<unknown> {
  return pending.then(
    () => undefined,
    (error: unknown) => error,
  );
}

test('the worker runs an agy implementer with stream-json, every tool allowed, no shared server and the prompt as one user message on stdin', async () => {
  const { recorder, request, args, stdin } = await fakeAgy(DONE);
  await runAgent(recorder, request);
  assert.deepEqual(await args(), [
    '--output-format',
    'stream-json',
    '--input-format',
    'stream-json',
    '--dangerously-skip-permissions',
    '--no-server',
  ]);
  const lines = (await stdin()).split('\n').filter((line) => line !== '');
  assert.deepEqual(
    lines.map((line) => JSON.parse(line)),
    [{ event: 'user', message: { content: 'hi\nthere' } }],
  );
});

test('a user who sets an agy model sees agy run with that model', async () => {
  const { recorder, request, args } = await fakeAgy(DONE);
  await runAgent(recorder, { ...request, model: 'gemini-test' });
  assert.deepEqual((await args()).slice(-2), ['--model', 'gemini-test']);
});

test('a user who sets an agy model with a colon sees agy run with the whole model, since agy has no thinking levels', async () => {
  const { recorder, request, args } = await fakeAgy(DONE);
  await runAgent(recorder, { ...request, model: 'gemini-test:high' });
  assert.deepEqual((await args()).slice(-2), ['--model', 'gemini-test:high']);
});

test('the worker runs an agy reviewer with settings that deny the file-writing tools', async () => {
  const { recorder, request, args } = await fakeAgy(DONE);
  await runAgent(recorder, { ...request, profile: REVIEWING });
  const given = await args();
  const settings = given[given.indexOf('--settings') + 1];
  assert.ok(given.includes('--dangerously-skip-permissions'));
  assert.ok(given.includes('--no-server'));
  assert.ok(
    (JSON.parse(settings ?? '{}') as { permissions: { deny: string[] } }).permissions.deny.includes(
      'write_file(*)',
    ),
  );
});

test('the worker gets the response, the usage, the conversation id and one tool call per tool step of an agy agent', async () => {
  const { recorder, request } = await fakeAgy([
    init(),
    ...tool(2, 'run_command', { CommandLine: 'ls -a' }),
    ...tool(4, 'write_file', { Path: 'b.txt' }),
    ...response(5, 'commit'),
    result('SUCCESS', { response: '  commit: fix: the thing\n' }),
  ]);
  const outcome = await runAgent(recorder, request);
  assert.equal(outcome.text, 'commit: fix: the thing');
  assert.equal(outcome.toolCalls, 2);
  assert.equal(outcome.sessionId, AGY_CONVERSATION);
  assert.deepEqual(outcome.usage, {
    input: 9947,
    output: 809,
    cacheRead: 24991,
    cacheWrite: 0,
    total: 35747,
  });
});

test('a user who runs an agy agent sees a tool event for each tool step and a tool.error event for each failed one', async () => {
  const { recorder, request } = await fakeAgy([
    init(),
    ...tool(2, 'run_command', { CommandLine: 'ls -a' }),
    ...tool(4, 'write_file', { Path: 'b.txt' }, 'ERROR'),
    ...response(5, 'done'),
    result('SUCCESS', { response: 'done' }),
  ]);
  await runAgent(recorder, { ...request, profile: REVIEWING });
  const records = await logRecords(recorder);
  assert.deepEqual(
    records
      .filter((record) => record.kind === 'tool')
      .map(({ tool: name, command, path }) => ({ name, command, path })),
    [
      { name: 'run_command', command: 'ls -a', path: undefined },
      { name: 'write_file', command: undefined, path: 'b.txt' },
    ],
  );
  assert.deepEqual(
    records.filter((record) => record.kind === 'tool.error').map(({ tool: name }) => name),
    ['write_file'],
  );
});

test('a user whose agy agent ends with an ERROR result gets the agent failed with its error text and no wait-and-retry', async () => {
  const { recorder, request } = await fakeAgy([
    result('ERROR', { conversation_id: '', error: 'model nope is not recognized' }),
  ]);
  const failure = await failureOf(runAgent(recorder, request));
  assert.equal((failure as Error).message, 'The coder agent failed: model nope is not recognized');
  assert.equal(passesWithTime(failure), false);
});

for (const [error, kind] of [
  ['Error 429: too many requests', 'rate_limit'],
  ['Rate limit reached', 'rate_limit'],
  ['The model is overloaded', 'overloaded'],
] as const) {
  test(`a user whose agy agent ends with the error "${error}" gets the account error ${kind} and a wait-and-retry`, async () => {
    const { recorder, request } = await fakeAgy([init(), result('ERROR', { error })]);
    const failure = await failureOf(runAgent(recorder, request));
    assert.equal(
      (failure as Error).message,
      `The coder agent failed with the account error ${kind}: ${error}`,
    );
    assert.equal(passesWithTime(failure), true);
  });
}

test('the worker saves every event of an agy agent as the session of its conversation', async () => {
  const events = [init(), ...tool(2, 'run_command', { CommandLine: 'ls' }), ...DONE.slice(1)];
  const { recorder, request } = await fakeAgy(events);
  await runAgent(recorder, request);
  const dir = join(recorder.logFile.replace(/\.jsonl$/, ''), 'sessions');
  assert.deepEqual(await readdir(dir), [`${AGY_CONVERSATION}.jsonl`]);
  const saved = await readFile(join(dir, `${AGY_CONVERSATION}.jsonl`), 'utf8');
  assert.deepEqual(
    saved
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line)),
    events,
  );
});

test('a user without agy on PATH gets an agent error that says agy was not found', async () => {
  const { recorder, request } = await fakeAgy(DONE);
  const runtime = { env: { PATH: join(request.cwd, 'empty') } };
  await assert.rejects(runAgent(recorder, { ...request, runtime }), {
    message: 'The coder agent could not start: agy was not found on PATH.',
  });
});
