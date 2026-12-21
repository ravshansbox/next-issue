import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runChildren, stopRunChildren, withRunChildren } from '../src/shared/children.mts';
import { passesWithTime, REVIEWING, runAgent } from '../src/worker/agents.mts';
import { fakeClaudeForPi, PI_DEFAULT_MODEL, type Step, text, toolUse } from './fake-claude.mts';
import { until } from './helpers.mts';
import { logRecords } from './log-records.mts';

type Body = {
  model: string;
  messages: Array<{ role: string; content: Array<{ type: string; text?: string }> }>;
  tools: Array<{ name: string }>;
};

async function pi(t: TestContext, steps: Step[] = []) {
  const fake = await fakeClaudeForPi(steps);
  t.after(fake.close);
  return {
    ...fake,
    sent: () => fake.bodies.map((body) => JSON.parse(body) as Body),
  };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const SAVE_PI_PID = toolUse('bash', { command: 'echo $PPID > pi.pid' });

const slow = (): Step => text('word '.repeat(3000), 20);

async function piPid(cwd: string): Promise<number> {
  return Number(await readFile(join(cwd, 'pi.pid'), 'utf8'));
}

test('the worker runs a pi agent with the model, the prompt and no saved pi session', async (t) => {
  const { recorder, request, sent, agentDir } = await pi(t, [text('done')]);
  await runAgent(recorder, { ...request, model: 'anthropic/claude-opus-4-5' });
  const [body] = sent();
  assert.equal(body?.model, 'claude-opus-4-5');
  assert.equal(body?.messages[0]?.content[0]?.text, 'hi');
  assert.equal(existsSync(join(agentDir, 'sessions')), false);
});

test('a user who sets a pi model with a thinking level sees pi run with the model and that thinking level', async (t) => {
  const { recorder, request, sent } = await pi(t, [text('done')]);
  await runAgent(recorder, { ...request, model: 'anthropic/claude-opus-4-5:low' });
  const body = sent()[0] as Body & { thinking?: { type?: string; budget_tokens?: number } };
  assert.equal(body.model, 'claude-opus-4-5');
  assert.deepEqual(
    { type: body.thinking?.type, budget: body.thinking?.budget_tokens },
    { type: 'enabled', budget: 2048 },
  );
});

test('a user who selects a pi model with a colon in its ID sends the full ID to the provider', async (t) => {
  const { recorder, request, sent, agentDir } = await pi(t, [text('done')]);
  const path = join(agentDir, 'models.json');
  const models = JSON.parse(await readFile(path, 'utf8'));
  const id = 'claude-opus-4-5:production';
  models.providers.anthropic.models = [{ id, name: 'Production Opus' }];
  await writeFile(path, JSON.stringify(models));

  await runAgent(recorder, { ...request, model: `anthropic/${id}` });
  assert.equal(sent()[0]?.model, id);
});

test('a user who explicitly selects pi with an unsupported thinking level gets an error that names the level and pi', async (t) => {
  const { recorder, request, sent } = await pi(t, [text('done')]);
  await assert.rejects(runAgent(recorder, { ...request, model: 'pi:claude-opus-4-5:ultra' }), {
    message:
      'The thinking level ultra of the model claude-opus-4-5:ultra is not supported by pi. Use one of: off, minimal, low, medium, high, xhigh, max.',
  });
  assert.equal(sent().length, 0);
});

test('the worker runs a pi agent with no model set on the default model of the pi setup', async (t) => {
  const { recorder, request, sent } = await pi(t, [text('done')]);
  await runAgent(recorder, request);
  assert.equal(sent()[0]?.model, PI_DEFAULT_MODEL);
});

test('the worker runs a pi reviewer with the same tools as the implementer', async (t) => {
  const { recorder, request, sent } = await pi(t, [text('done')]);
  await runAgent(recorder, { ...request, profile: REVIEWING });
  const tools = sent()[0]?.tools.map((tool) => tool.name);
  assert.ok(tools?.includes('bash'));
  assert.ok(tools?.includes('write'));
  assert.ok(tools?.includes('edit'));
});

test('the worker gets the text of the last assistant message, the tool calls, the turns and the model of a pi agent', async (t) => {
  const { recorder, request } = await pi(t, [
    toolUse('bash', { command: 'ls' }),
    text('  commit: fix: the thing  '),
  ]);
  const result = await runAgent(recorder, request);
  assert.equal(result.text, 'commit: fix: the thing');
  assert.equal(result.toolCalls, 1);
  assert.equal(result.turns, 2);
  assert.equal(result.model, PI_DEFAULT_MODEL);
  assert.equal(typeof result.sessionId, 'string');
  assert.deepEqual(result.usage, { input: 14, output: 10, cacheRead: 0, cacheWrite: 0, total: 24 });
});

test('a user who runs a pi agent sees a tool event for each tool it starts and a tool.error event for each tool that fails', async (t) => {
  const { recorder, request } = await pi(t, [
    toolUse('bash', { command: 'echo ok' }),
    toolUse('read', { path: 'missing.txt' }),
    text('done'),
  ]);
  await runAgent(recorder, request);
  const records = await logRecords(recorder);
  assert.deepEqual(
    records.filter((record) => record.kind === 'tool').map(({ tool, command }) => [tool, command]),
    [
      ['bash', 'echo ok'],
      ['read', undefined],
    ],
  );
  assert.deepEqual(
    records.filter((record) => record.kind === 'tool.error').map(({ tool }) => tool),
    ['read'],
  );
});

test('a user whose pi agent gets an error from its model gets the agent failed with the error message and no wait-and-retry', async (t) => {
  const { recorder, request } = await pi(t, [{ error: 'pi says no' }]);
  const failure = await runAgent(recorder, request).then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.match((failure as Error).message, /^The coder agent failed: .*pi says no/);
  assert.equal(passesWithTime(failure), false);
});

test('a user whose pi agent aborts its model reply gets the agent failed with the abort message and no wait-and-retry', async (t) => {
  const { recorder, request, agentDir } = await pi(t, [slow()]);
  await mkdir(join(agentDir, 'extensions'));
  await writeFile(
    join(agentDir, 'extensions', 'abort.ts'),
    'export default function (pi) { pi.on("message_update", (_event, ctx) => ctx.abort()); }\n',
  );
  const failure = await runAgent(recorder, request).then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.equal((failure as Error).message, 'The coder agent failed: This operation was aborted');
  assert.equal(passesWithTime(failure), false);
});

test('a user whose pi agent times out gets a timeout error and the pi process killed', async (t) => {
  const { recorder, request } = await pi(t, [SAVE_PI_PID, slow()]);
  await assert.rejects(runAgent(recorder, { ...request, timeoutMs: 4_000 }), {
    message: 'The coder agent did not finish in 4000 ms.',
  });
  assert.equal(alive(await piPid(request.cwd)), false);
});

test('a user who stops a run now while a pi agent runs gets a stopped run and the pi process killed', async (t) => {
  const { recorder, request } = await pi(t, [SAVE_PI_PID, slow()]);
  const children = runChildren();
  const running = withRunChildren(children, () => runAgent(recorder, request));
  await until(() => existsSync(join(request.cwd, 'pi.pid')), 'pi to run its tool');
  stopRunChildren(children);
  await assert.rejects(running, { message: 'The run stopped.' });
  assert.equal(alive(await piPid(request.cwd)), false);
});

test('the worker saves the session of a pi agent under the session folder of the run', async (t) => {
  const { recorder, request } = await pi(t, [toolUse('bash', { command: 'ls' }), text('done')]);
  const result = await runAgent(recorder, request);
  const dir = join(recorder.logFile.replace(/\.jsonl$/, ''), 'sessions');
  assert.deepEqual(await readdir(dir), [`${result.sessionId}.jsonl`]);
  const saved = await readFile(join(dir, `${result.sessionId}.jsonl`), 'utf8');
  assert.match(saved, /"tool_execution_start"/);
  assert.match(saved, /"message_end"/);
});

test('a user without pi on PATH gets an agent error that says pi was not found', async (t) => {
  const { recorder, request } = await pi(t);
  const runtime = { env: { ...request.runtime.env, PATH: join(request.cwd, 'empty') } };
  await assert.rejects(runAgent(recorder, { ...request, runtime }), {
    message: 'The coder agent could not start: pi was not found on PATH.',
  });
});

test('a user whose pi exits with an error code and a stderr message gets that message in the agent error', async (t) => {
  const { recorder, request, sent } = await pi(t);
  await assert.rejects(runAgent(recorder, { ...request, model: 'unknown/model' }), {
    message:
      /^The coder agent failed: pi exited with code 1: Error: Model "unknown\/model" not found\./,
  });
  assert.equal(sent().length, 0);
});

const SAVE_COMMAND_PID = toolUse('bash', { command: 'echo $$ > command.pid; exec sleep 600' });

async function commandPid(t: TestContext, cwd: string): Promise<number> {
  await until(() => existsSync(join(cwd, 'command.pid')), 'pi to run its command');
  const pid = Number(await readFile(join(cwd, 'command.pid'), 'utf8'));
  t.after(() => {
    if (alive(pid)) {
      process.kill(pid, 'SIGKILL');
    }
  });
  return pid;
}

test('a user whose pi agent times out while its command runs gets that command killed too', async (t) => {
  const { recorder, request } = await pi(t, [SAVE_COMMAND_PID, text('done')]);
  await assert.rejects(runAgent(recorder, { ...request, timeoutMs: 4_000 }), {
    message: 'The coder agent did not finish in 4000 ms.',
  });
  const pid = await commandPid(t, request.cwd);
  await until(() => !alive(pid), 'the command of the timed-out pi agent to end');
});

test('a user who stops a run now while a pi agent runs a command gets that command killed too', async (t) => {
  const { recorder, request } = await pi(t, [SAVE_COMMAND_PID, text('done')]);
  const children = runChildren();
  const running = withRunChildren(children, () => runAgent(recorder, request));
  const pid = await commandPid(t, request.cwd);
  stopRunChildren(children);
  await assert.rejects(running, { message: 'The run stopped.' });
  await until(() => !alive(pid), 'the command of the stopped pi agent to end');
});

test('a user whose pi agent gets a model error with the marker 429 gets the account error rate_limit and a wait-and-retry', async (t) => {
  const { recorder, request } = await pi(t, [{ error: 'Error 429: too many' }]);
  const failure = await runAgent(recorder, request).then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.match(
    (failure as Error).message,
    /^The coder agent failed with the account error rate_limit: .*Error/,
  );
  assert.equal(passesWithTime(failure), true);
});

test('a user whose pi agent gets a model error with the marker rate limit gets the account error rate_limit and a wait-and-retry', async (t) => {
  const { recorder, request } = await pi(t, [{ error: 'Rate limit reached' }]);
  const failure = await runAgent(recorder, request).then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.match(
    (failure as Error).message,
    /^The coder agent failed with the account error rate_limit: .*Rate/,
  );
  assert.equal(passesWithTime(failure), true);
});

test('a user whose pi agent gets a model error with the marker quota gets the account error rate_limit and a wait-and-retry', async (t) => {
  const { recorder, request } = await pi(t, [{ error: 'You exceeded your current quota' }]);
  const failure = await runAgent(recorder, request).then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.match(
    (failure as Error).message,
    /^The coder agent failed with the account error rate_limit: .*You/,
  );
  assert.equal(passesWithTime(failure), true);
});

test('a user whose pi agent gets a model error with the marker usage limit gets the account error rate_limit and a wait-and-retry', async (t) => {
  const { recorder, request } = await pi(t, [{ error: 'The usage limit has been reached' }]);
  const failure = await runAgent(recorder, request).then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.match(
    (failure as Error).message,
    /^The coder agent failed with the account error rate_limit: .*The usage/,
  );
  assert.equal(passesWithTime(failure), true);
});

test('a user whose pi agent gets a model error with the marker overloaded gets the account error overloaded and a wait-and-retry', async (t) => {
  const { recorder, request } = await pi(t, [{ error: 'Overloaded, try later' }]);
  const failure = await runAgent(recorder, request).then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.match(
    (failure as Error).message,
    /^The coder agent failed with the account error overloaded: .*Overloaded,/,
  );
  assert.equal(passesWithTime(failure), true);
});

test('a user whose pi agent gets a model error with the marker 529 gets the account error overloaded and a wait-and-retry', async (t) => {
  const { recorder, request } = await pi(t, [{ error: 'Error 529 from API' }]);
  const failure = await runAgent(recorder, request).then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.match(
    (failure as Error).message,
    /^The coder agent failed with the account error overloaded: .*Error/,
  );
  assert.equal(passesWithTime(failure), true);
});
