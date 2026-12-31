import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type TestContext } from 'vitest';
import { runChildren, stopRunChildren, withRunChildren } from '../src/shared/children.mts';
import { passesWithTime, runAgent } from '../src/worker/agents.mts';
import { render } from '../src/shared/render.mts';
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
  t.onTestFinished(fake.close);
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
  expect(body?.model).toBe('claude-opus-4-5');
  expect(body?.messages[0]?.content[0]?.text).toBe('hi');
  expect(existsSync(join(agentDir, 'sessions'))).toBe(false);
});

test('a user who sets a pi model with a thinking level sees pi run with the model and that thinking level', async (t) => {
  const { recorder, request, sent } = await pi(t, [text('done')]);
  await runAgent(recorder, { ...request, model: 'anthropic/claude-opus-4-5:low' });
  const body = sent()[0] as Body & { thinking?: { type?: string; budget_tokens?: number } };
  expect(body.model).toBe('claude-opus-4-5');
  expect({ type: body.thinking?.type, budget: body.thinking?.budget_tokens }).toStrictEqual({
    type: 'enabled',
    budget: 2048,
  });
});

test('a user who selects a pi model with a colon in its ID sends the full ID to the provider', async (t) => {
  const { recorder, request, sent, agentDir } = await pi(t, [text('done')]);
  const path = join(agentDir, 'models.json');
  const models = JSON.parse(await readFile(path, 'utf8'));
  const id = 'claude-opus-4-5:production';
  models.providers.anthropic.models = [{ id, name: 'Production Opus' }];
  await writeFile(path, JSON.stringify(models));

  await runAgent(recorder, { ...request, model: `anthropic/${id}` });
  expect(sent()[0]?.model).toBe(id);
});

test('a user who selects pi: with an unsupported thinking level gets the error of pi that names the model', async (t) => {
  const { recorder, request, sent } = await pi(t, [text('done')]);
  await expect(
    runAgent(recorder, { ...request, model: 'pi:claude-opus-4-5:ultra' }),
  ).rejects.toThrow('Model "claude-opus-4-5:ultra" not found');
  expect(sent().length).toBe(0);
});

test('the worker runs a pi agent with no model set on the default model of the pi setup', async (t) => {
  const { recorder, request, sent } = await pi(t, [text('done')]);
  await runAgent(recorder, request);
  expect(sent()[0]?.model).toBe(PI_DEFAULT_MODEL);
});

test('the worker runs a pi agent with the bash, write and edit tools', async (t) => {
  const { recorder, request, sent } = await pi(t, [text('done')]);
  await runAgent(recorder, request);
  const tools = sent()[0]?.tools.map((tool) => tool.name);
  expect(tools?.includes('bash')).toBeTruthy();
  expect(tools?.includes('write')).toBeTruthy();
  expect(tools?.includes('edit')).toBeTruthy();
});

test('the worker gets the text of the last assistant message, the tool calls, the turns and the model of a pi agent', async (t) => {
  const { recorder, request } = await pi(t, [
    toolUse('bash', { command: 'ls' }),
    text('  commit: fix: the thing  '),
  ]);
  const result = await runAgent(recorder, request);
  expect(result.text).toBe('commit: fix: the thing');
  expect(result.toolCalls).toBe(1);
  expect(result.turns).toBe(2);
  expect(result.model).toBe(PI_DEFAULT_MODEL);
  expect(typeof result.sessionId).toBe('string');
  expect(result.usage).toStrictEqual({
    input: 14,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    total: 24,
  });
});

test('a user who runs a pi agent sees a tool event for each tool it starts and a tool.error event for each tool that fails', async (t) => {
  const { recorder, request } = await pi(t, [
    toolUse('bash', { command: 'echo ok' }),
    toolUse('read', { path: 'missing.txt' }),
    text('done'),
  ]);
  await runAgent(recorder, request);
  const records = await logRecords(recorder);
  expect(
    records.filter((record) => record.kind === 'tool').map(({ tool, command }) => [tool, command]),
  ).toStrictEqual([
    ['bash', 'echo ok'],
    ['read', undefined],
  ]);
  expect(
    records.filter((record) => record.kind === 'tool.error').map(({ tool }) => tool),
  ).toStrictEqual(['read']);
});

test('a user who reads the log of a pi agent sees the path of each read, write and edit call', async (t) => {
  const steps: Step[] = [];
  const { recorder, request } = await pi(t, steps);
  const note = join(request.cwd, 'src', 'note.txt');
  const outside = join(request.cwd, '..', 'missing.txt');
  steps.push(
    toolUse('write', { path: note, content: 'one' }),
    toolUse('read', { path: 'src/note.txt' }),
    toolUse('edit', { path: note, edits: [{ oldText: 'one', newText: 'two' }] }),
    toolUse('read', { path: outside }),
    text('done'),
  );
  await runAgent(recorder, request);
  const lines = (await logRecords(recorder))
    .filter((record) => record.kind === 'tool')
    .map((record) =>
      render(record)
        .trimEnd()
        .replace(/^.*? coder\.tool /, ''),
    );
  expect(lines).toStrictEqual([
    'name=write path=src/note.txt',
    'name=read path=src/note.txt',
    'name=edit path=src/note.txt',
    `name=read path=${outside}`,
  ]);
});

test('a user whose pi agent gets an error from its model gets the agent failed with the error message and no wait-and-retry', async (t) => {
  const { recorder, request } = await pi(t, [{ error: 'pi says no' }]);
  const failure = await runAgent(recorder, request).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect((failure as Error).message).toMatch(/^The coder agent failed: .*pi says no/);
  expect(passesWithTime(failure)).toBe(false);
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
  expect((failure as Error).message).toBe('The coder agent failed: This operation was aborted');
  expect(passesWithTime(failure)).toBe(false);
});

test('a user whose pi agent times out gets a timeout error and the pi process killed', async (t) => {
  const { recorder, request } = await pi(t, [SAVE_PI_PID, slow()]);
  await expect(runAgent(recorder, { ...request, timeoutMs: 4_000 })).rejects.toThrow(
    expect.objectContaining({ message: 'The coder agent did not finish in 4000 ms.' }),
  );
  expect(alive(await piPid(request.cwd))).toBe(false);
});

test('a user who stops a run now while a pi agent runs gets a stopped run and the pi process killed', async (t) => {
  const { recorder, request } = await pi(t, [SAVE_PI_PID, slow()]);
  const children = runChildren();
  const running = withRunChildren(children, () => runAgent(recorder, request));
  await until(() => existsSync(join(request.cwd, 'pi.pid')), 'pi to run its tool');
  stopRunChildren(children);
  await expect(running).rejects.toThrow(expect.objectContaining({ message: 'The run stopped.' }));
  expect(alive(await piPid(request.cwd))).toBe(false);
});

test('the worker saves the session of a pi agent under the session folder of the run', async (t) => {
  const { recorder, request } = await pi(t, [toolUse('bash', { command: 'ls' }), text('done')]);
  const result = await runAgent(recorder, request);
  const dir = join(recorder.logFile.replace(/\.jsonl$/, ''), 'sessions');
  expect(await readdir(dir)).toStrictEqual([`${result.sessionId}.jsonl`]);
  const saved = await readFile(join(dir, `${result.sessionId}.jsonl`), 'utf8');
  expect(saved).toMatch(/"tool_execution_start"/);
  expect(saved).toMatch(/"message_end"/);
});

async function savedEvents(recorder: { sessionDir: string }) {
  const [name] = await readdir(recorder.sessionDir);
  const saved = await readFile(join(recorder.sessionDir, name!), 'utf8');
  return saved
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test('a user who reads the saved session of a pi agent finds the finished messages and the tool starts and results without partial updates', async (t) => {
  const { recorder, request } = await pi(t, [
    toolUse('bash', { command: 'echo tool-output' }),
    toolUse('read', { path: 'missing.txt' }),
    text('all done'),
  ]);
  await runAgent(recorder, request);
  const events = await savedEvents(recorder);
  const types = events.map((event) => event.type);
  expect(types).not.toContain('tool_execution_update');
  expect(types).not.toContain('message_update');
  const of = (type: string) => JSON.stringify(events.filter((event) => event.type === type));
  expect(of('message_end')).toContain('all done');
  expect(of('tool_execution_start')).toContain('echo tool-output');
  expect(
    events
      .filter((event) => event.type === 'tool_execution_end')
      .map(({ toolName, isError }) => [toolName, isError]),
  ).toStrictEqual([
    ['bash', false],
    ['read', true],
  ]);
  expect(of('tool_execution_end')).toContain('tool-output');
});

test('a user who reads the saved session of a failed pi agent finds the error of its model', async (t) => {
  const { recorder, request } = await pi(t, [{ error: 'pi says no' }]);
  await expect(runAgent(recorder, request)).rejects.toThrow('pi says no');
  expect(JSON.stringify(await savedEvents(recorder))).toContain('pi says no');
});

test('a user without pi on PATH gets an agent error that says pi was not found', async (t) => {
  const { recorder, request } = await pi(t);
  const runtime = { env: { ...request.runtime.env, PATH: join(request.cwd, 'empty') } };
  await expect(runAgent(recorder, { ...request, runtime })).rejects.toThrow(
    expect.objectContaining({
      message: 'The coder agent could not start: pi was not found on PATH.',
    }),
  );
});

test('a user whose pi exits with an error code and a stderr message gets that message in the agent error', async (t) => {
  const { recorder, request, sent } = await pi(t);
  await expect(runAgent(recorder, { ...request, model: 'unknown/model' })).rejects.toThrow(
    expect.objectContaining({
      message: expect.stringMatching(
        /^The coder agent failed: pi exited with code 1: Error: Model "unknown\/model" not found\./,
      ),
    }),
  );
  expect(sent().length).toBe(0);
});

const SAVE_COMMAND_PID = toolUse('bash', { command: 'echo $$ > command.pid; exec sleep 600' });

async function commandPid(t: TestContext, cwd: string): Promise<number> {
  await until(() => existsSync(join(cwd, 'command.pid')), 'pi to run its command');
  const pid = Number(await readFile(join(cwd, 'command.pid'), 'utf8'));
  t.onTestFinished(() => {
    if (alive(pid)) {
      process.kill(pid, 'SIGKILL');
    }
  });
  return pid;
}

test('a user whose pi agent times out while its command runs gets that command killed too', async (t) => {
  const { recorder, request } = await pi(t, [SAVE_COMMAND_PID, text('done')]);
  await expect(runAgent(recorder, { ...request, timeoutMs: 4_000 })).rejects.toThrow(
    expect.objectContaining({ message: 'The coder agent did not finish in 4000 ms.' }),
  );
  const pid = await commandPid(t, request.cwd);
  await until(() => !alive(pid), 'the command of the timed-out pi agent to end');
});

test('a user who stops a run now while a pi agent runs a command gets that command killed too', async (t) => {
  const { recorder, request } = await pi(t, [SAVE_COMMAND_PID, text('done')]);
  const children = runChildren();
  const running = withRunChildren(children, () => runAgent(recorder, request));
  const pid = await commandPid(t, request.cwd);
  stopRunChildren(children);
  await expect(running).rejects.toThrow(expect.objectContaining({ message: 'The run stopped.' }));
  await until(() => !alive(pid), 'the command of the stopped pi agent to end');
});

test('a user whose pi agent gets a model error with the marker 429 gets the account error rate_limit and a wait-and-retry', async (t) => {
  const { recorder, request } = await pi(t, [{ error: 'Error 429: too many' }]);
  const failure = await runAgent(recorder, request).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect((failure as Error).message).toMatch(
    /^The coder agent failed with the account error rate_limit: .*Error/,
  );
  expect(passesWithTime(failure)).toBe(true);
});

test('a user whose pi agent gets a model error with the marker rate limit gets the account error rate_limit and a wait-and-retry', async (t) => {
  const { recorder, request } = await pi(t, [{ error: 'Rate limit reached' }]);
  const failure = await runAgent(recorder, request).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect((failure as Error).message).toMatch(
    /^The coder agent failed with the account error rate_limit: .*Rate/,
  );
  expect(passesWithTime(failure)).toBe(true);
});

test('a user whose pi agent gets a model error with the marker quota gets the account error rate_limit and a wait-and-retry', async (t) => {
  const { recorder, request } = await pi(t, [{ error: 'You exceeded your current quota' }]);
  const failure = await runAgent(recorder, request).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect((failure as Error).message).toMatch(
    /^The coder agent failed with the account error rate_limit: .*You/,
  );
  expect(passesWithTime(failure)).toBe(true);
});

test('a user whose pi agent gets a model error with the marker usage limit gets the account error rate_limit and a wait-and-retry', async (t) => {
  const { recorder, request } = await pi(t, [{ error: 'The usage limit has been reached' }]);
  const failure = await runAgent(recorder, request).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect((failure as Error).message).toMatch(
    /^The coder agent failed with the account error rate_limit: .*The usage/,
  );
  expect(passesWithTime(failure)).toBe(true);
});

test('a user whose pi agent gets a model error with the marker overloaded gets the account error overloaded and a wait-and-retry', async (t) => {
  const { recorder, request } = await pi(t, [{ error: 'Overloaded, try later' }]);
  const failure = await runAgent(recorder, request).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect((failure as Error).message).toMatch(
    /^The coder agent failed with the account error overloaded: .*Overloaded,/,
  );
  expect(passesWithTime(failure)).toBe(true);
});

test('a user whose pi agent gets a model error with the marker 529 gets the account error overloaded and a wait-and-retry', async (t) => {
  const { recorder, request } = await pi(t, [{ error: 'Error 529 from API' }]);
  const failure = await runAgent(recorder, request).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect((failure as Error).message).toMatch(
    /^The coder agent failed with the account error overloaded: .*Error/,
  );
  expect(passesWithTime(failure)).toBe(true);
});
