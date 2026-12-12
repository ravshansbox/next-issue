import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { runChildren, stopRunChildren, withRunChildren } from '../src/shared/children.mts';
import { passesWithTime, REVIEWING, runAgent } from '../src/worker/agents.mts';
import { fakePi, PI_SETTLED, piAssistant, piSession, piTool, piUser } from './fake-pi.mts';
import { until } from './helpers.mts';
import { logRecords } from './log-records.mts';

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('the worker runs a pi agent as pi --mode json --no-session with the model and gives it the prompt on stdin', async () => {
  const fake = await fakePi([piSession(), piAssistant('done'), PI_SETTLED]);
  await runAgent(fake.recorder, { ...fake.request, model: 'anthropic/claude-opus' });
  const call = await fake.call();
  assert.deepEqual(call.args, [
    '--mode',
    'json',
    '--no-session',
    '--model',
    'anthropic/claude-opus',
  ]);
  assert.equal(call.stdin, 'hi');
});

test('the worker runs a pi agent with no model set without --model', async () => {
  const fake = await fakePi([piSession(), piAssistant('done')]);
  await runAgent(fake.recorder, fake.request);
  assert.deepEqual((await fake.call()).args, ['--mode', 'json', '--no-session']);
});

test('the worker runs a pi reviewer or hunter with its write and edit tools excluded', async () => {
  const fake = await fakePi([piSession(), piAssistant('done')]);
  await runAgent(fake.recorder, { ...fake.request, profile: REVIEWING });
  assert.deepEqual((await fake.call()).args, [
    '--mode',
    'json',
    '--no-session',
    '--exclude-tools',
    'write,edit',
  ]);
});

test('the worker gets the text of the last assistant message, the tool calls, the turns and the model of a pi agent', async () => {
  const fake = await fakePi([
    piSession(),
    piUser('hi'),
    piAssistant('looking'),
    ...piTool('call_1', 'bash', { command: 'ls' }),
    piAssistant('  commit: fix: the thing  '),
    PI_SETTLED,
  ]);
  const result = await runAgent(fake.recorder, fake.request);
  assert.equal(result.text, 'commit: fix: the thing');
  assert.equal(result.toolCalls, 1);
  assert.equal(result.turns, 2);
  assert.equal(result.model, 'pi-test-model');
  assert.equal(result.sessionId, 'pi-session-1');
  assert.deepEqual(result.usage, {
    input: 14,
    output: 10,
    cacheRead: 4,
    cacheWrite: 2,
    total: 30,
  });
});

test('a user who runs a pi agent sees a tool event for each tool it starts and a tool.error event for each tool that fails', async () => {
  const fake = await fakePi([
    piSession(),
    ...piTool('call_1', 'bash', { command: 'npm test' }),
    ...piTool('call_2', 'read', { path: 'a.txt' }, true),
    piAssistant('done'),
  ]);
  await runAgent(fake.recorder, fake.request);
  const records = await logRecords(fake.recorder);
  assert.deepEqual(
    records.filter((record) => record.kind === 'tool').map(({ tool, command }) => [tool, command]),
    [
      ['bash', 'npm test'],
      ['read', undefined],
    ],
  );
  assert.deepEqual(
    records.filter((record) => record.kind === 'tool.error').map(({ tool }) => tool),
    ['read'],
  );
});

test('a user whose pi agent ends with stopReason error or aborted gets the agent failed with its errorMessage and no wait-and-retry', async () => {
  for (const stopReason of ['error', 'aborted']) {
    const fake = await fakePi([piSession(), piAssistant('', stopReason, 'rate limit reached')]);
    const failure = await runAgent(fake.recorder, fake.request).then(
      () => undefined,
      (error: unknown) => error,
    );
    assert.equal((failure as Error).message, 'The coder agent failed: rate limit reached');
    assert.equal(passesWithTime(failure), false);
  }
});

test('a user whose pi agent times out gets a timeout error and the pi process killed', async () => {
  const fake = await fakePi([piSession(), piAssistant('working')], { hangMs: 60_000 });
  await assert.rejects(runAgent(fake.recorder, { ...fake.request, timeoutMs: 1_000 }), {
    message: 'The coder agent did not finish in 1000 ms.',
  });
  assert.equal(alive((await fake.call()).pid), false);
});

test('a user who stops a run now while a pi agent runs gets a stopped run and the pi process killed', async () => {
  const fake = await fakePi([piSession(), piAssistant('working')], { hangMs: 60_000 });
  const children = runChildren();
  const running = withRunChildren(children, () => runAgent(fake.recorder, fake.request));
  await until(() => existsSync(join(fake.root, 'pi-call.json')), 'pi to start');
  stopRunChildren(children);
  await assert.rejects(running, { message: 'The run stopped.' });
  assert.equal(alive((await fake.call()).pid), false);
});

test('the worker saves the session of a pi agent under the session folder of the run', async () => {
  const fake = await fakePi([
    piSession('pi-session-7'),
    ...piTool('call_1', 'bash', { command: 'ls' }),
    piAssistant('done'),
  ]);
  await runAgent(fake.recorder, fake.request);
  const dir = join(fake.recorder.logFile.replace(/\.jsonl$/, ''), 'sessions');
  assert.deepEqual(await readdir(dir), ['pi-session-7.jsonl']);
  const saved = await readFile(join(dir, 'pi-session-7.jsonl'), 'utf8');
  assert.match(saved, /"tool_execution_start"/);
  assert.match(saved, /"message_end"/);
});

test('a user without pi on PATH gets an agent error that says pi was not found', async () => {
  const fake = await fakePi([]);
  const runtime = { env: { PATH: join(fake.root, 'empty') } };
  await assert.rejects(runAgent(fake.recorder, { ...fake.request, runtime }), {
    message: 'The coder agent could not start: pi was not found on PATH.',
  });
});

test('a user whose pi exits with an error code and no failed message gets an agent error with that code', async () => {
  const fake = await fakePi([piSession()], { exitCode: 3 });
  await assert.rejects(runAgent(fake.recorder, fake.request), {
    message: 'The coder agent failed: pi exited with code 3.',
  });
});
