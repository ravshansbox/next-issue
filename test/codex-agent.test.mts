import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type TestContext } from 'vitest';
import { runChildren, stopRunChildren, withRunChildren } from '../src/shared/children.mts';
import { passesWithTime, REVIEWING, runAgent } from '../src/worker/agents.mts';
import { Recorder } from '../src/worker/observe.mts';
import {
  CODEX_DEFAULT_MODEL,
  command,
  DROPPED,
  fakeOpenAi,
  type Reply,
  text,
} from './fake-openai.mts';
import { until } from './helpers.mts';
import { logRecords } from './log-records.mts';

type Body = {
  model: string;
  input: Array<{ role?: string; content?: Array<{ type: string; text?: string }> }>;
};

async function codex(t: TestContext, steps: Reply[] = []) {
  const fake = await fakeOpenAi(steps);
  t.onTestFinished(fake.close);
  return {
    ...fake,
    sent: () => fake.bodies.map((body) => JSON.parse(body) as Body),
  };
}

function texts(body: Body | undefined): string[] {
  return (body?.input ?? []).flatMap((item) =>
    (item.content ?? []).map((block) => block.text ?? ''),
  );
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const SAVE_CODEX_PID = command('echo $PPID > codex.pid');

const slow = (): Reply => text('word '.repeat(3000), 20);

async function codexPid(cwd: string): Promise<number> {
  return Number(await readFile(join(cwd, 'codex.pid'), 'utf8'));
}

test('the worker runs a codex agent with the model, the prompt and no saved codex session', async (t) => {
  const { recorder, request, sent, codexHome } = await codex(t, [text('done')]);
  await runAgent(recorder, { ...request, model: 'gpt-other' });
  const [body] = sent();
  expect(body?.model).toBe('gpt-other');
  expect(texts(body).includes('hi')).toBeTruthy();
  expect(existsSync(join(codexHome, 'sessions'))).toBe(false);
});

test('a user who sets a codex model with a thinking level sees codex run with the model and that reasoning effort', async (t) => {
  const { recorder, request, sent } = await codex(t, [text('done')]);
  await runAgent(recorder, { ...request, model: 'gpt-other:high' });
  const body = sent()[0] as Body & { reasoning?: { effort?: string } };
  expect(body.model).toBe('gpt-other');
  expect(body.reasoning?.effort).toBe('high');
});

test('a user who sets a thinking level that codex does not support gets an error that names the level and codex', async (t) => {
  const { recorder, request, sent } = await codex(t, [text('done')]);
  await expect(runAgent(recorder, { ...request, model: 'gpt-other:off' })).rejects.toThrow(
    expect.objectContaining({
      message:
        'The thinking level off of the model gpt-other:off is not supported by codex. Use one of: none, minimal, low, medium, high, xhigh, max, ultra.',
    }),
  );
  expect(sent().length).toBe(0);
});

test('the worker runs a codex agent with no model set on the default model of the codex setup', async (t) => {
  const { recorder, request, sent } = await codex(t, [text('done')]);
  await runAgent(recorder, request);
  expect(sent()[0]?.model).toBe(CODEX_DEFAULT_MODEL);
});

test('the worker runs a codex implementer, fixer or hunter with no sandbox and no approvals', async (t) => {
  const { recorder, request, sent } = await codex(t, [text('done')]);
  await runAgent(recorder, request);
  const permissions = texts(sent()[0]).join('\n');
  expect(permissions).toMatch(/`sandbox_mode` is `danger-full-access`/);
  expect(permissions).toMatch(/Approval policy is currently never/);
});

test('the worker runs a codex reviewer with no sandbox and no approvals like the implementer', async (t) => {
  const { recorder, request, sent } = await codex(t, [text('done')]);
  await runAgent(recorder, { ...request, profile: REVIEWING });
  const permissions = texts(sent()[0]).join('\n');
  expect(permissions).toMatch(/`sandbox_mode` is `danger-full-access`/);
  expect(permissions).toMatch(/Approval policy is currently never/);
});

test('the worker gets the final agent message, the tool calls and the usage of the turn of a codex agent', async (t) => {
  const { recorder, request } = await codex(t, [command('ls'), text('  commit: fix: the thing  ')]);
  const result = await runAgent(recorder, request);
  expect(result.text).toBe('commit: fix: the thing');
  expect(result.toolCalls).toBe(1);
  expect(result.turns).toBe(1);
  expect(typeof result.sessionId).toBe('string');
  expect(result.usage).toStrictEqual({
    input: 10,
    output: 10,
    cacheRead: 4,
    cacheWrite: 0,
    total: 24,
  });
});

test('a user who runs a codex agent sees a tool event for each command it starts and a tool.error event for each command that fails', async (t) => {
  const { recorder, request } = await codex(t, [
    command('echo ok'),
    command('cat missing.txt'),
    text('done'),
  ]);
  await runAgent(recorder, request);
  const records = await logRecords(recorder);
  const tools = records.filter((record) => record.kind === 'tool');
  expect(tools.map(({ tool }) => tool)).toStrictEqual(['command_execution', 'command_execution']);
  expect(String(tools[0]?.command)).toMatch(/echo ok/);
  expect(String(tools[1]?.command)).toMatch(/cat missing\.txt/);
  expect(
    records.filter((record) => record.kind === 'tool.error').map(({ tool }) => tool),
  ).toStrictEqual(['command_execution']);
});

test('a user whose codex agent changes a file sees a file_change tool event and console line with no command', async (t) => {
  const { request } = await codex(t, [
    command(
      "apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: note.txt\n+hi\n*** End Patch\nEOF",
    ),
    text('done'),
  ]);
  const lines: string[] = [];
  const recorder = await Recorder.create(request.cwd, undefined, undefined, (line) => {
    lines.push(line);
  });
  await runAgent(recorder, request);
  const tools = (await logRecords(recorder)).filter((record) => record.kind === 'tool');
  expect(tools.map((record) => [record.tool, 'command' in record])).toStrictEqual([
    ['file_change', false],
  ]);
  const toolLines = lines.filter((line) => line.includes('coder.tool '));
  expect(toolLines.length).toBe(1);
  expect(toolLines[0] ?? '').toMatch(/name=file_change\n$/);
});

test('a user whose codex agent gets an error from its model gets the agent failed with the error message and no wait-and-retry', async (t) => {
  const { recorder, request, sent } = await codex(t, [{ error: 'codex says no' }]);
  const failure = await runAgent(recorder, request).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect((failure as Error).message).toMatch(/^The coder agent failed: .*codex says no/);
  expect(passesWithTime(failure)).toBe(false);
  expect(sent().length).toBe(1);
});

test('a user whose codex agent loses a model stream that codex retries gets the final agent message with no error', async (t) => {
  const { recorder, request, sent } = await codex(t, [DROPPED, text('commit: fix: the thing')]);
  const result = await runAgent(recorder, request);
  expect(result.text).toBe('commit: fix: the thing');
  expect(sent().length).toBe(2);
});

test('a user whose codex agent loses every retried model stream gets the agent failed with the message of the failed turn', async (t) => {
  const { recorder, request, sent } = await codex(t, [DROPPED, DROPPED]);
  await expect(runAgent(recorder, request)).rejects.toThrow(
    expect.objectContaining({
      message: expect.stringMatching(
        /^The coder agent failed: stream disconnected before completion: /,
      ),
    }),
  );
  expect(sent().length).toBe(2);
});

test('a user whose codex agent times out gets a timeout error and the codex process killed', async (t) => {
  const { recorder, request } = await codex(t, [SAVE_CODEX_PID, slow()]);
  await expect(runAgent(recorder, { ...request, timeoutMs: 4_000 })).rejects.toThrow(
    expect.objectContaining({ message: 'The coder agent did not finish in 4000 ms.' }),
  );
  expect(alive(await codexPid(request.cwd))).toBe(false);
});

test('a user who stops a run now while a codex agent runs gets a stopped run and the codex process killed', async (t) => {
  const { recorder, request } = await codex(t, [SAVE_CODEX_PID, slow()]);
  const children = runChildren();
  const running = withRunChildren(children, () => runAgent(recorder, request));
  await until(() => existsSync(join(request.cwd, 'codex.pid')), 'codex to run its command');
  stopRunChildren(children);
  await expect(running).rejects.toThrow(expect.objectContaining({ message: 'The run stopped.' }));
  expect(alive(await codexPid(request.cwd))).toBe(false);
});

test('the worker saves the session of a codex agent under the session folder of the run', async (t) => {
  const { recorder, request } = await codex(t, [command('ls'), text('done')]);
  const result = await runAgent(recorder, request);
  const dir = join(recorder.logFile.replace(/\.jsonl$/, ''), 'sessions');
  expect(await readdir(dir)).toStrictEqual([`${result.sessionId}.jsonl`]);
  const saved = await readFile(join(dir, `${result.sessionId}.jsonl`), 'utf8');
  expect(saved).toMatch(/"thread.started"/);
  expect(saved).toMatch(/"turn.completed"/);
});

test('a user without codex on PATH gets an agent error that says codex was not found', async (t) => {
  const { recorder, request } = await codex(t);
  const runtime = { env: { ...request.runtime.env, PATH: join(request.cwd, 'empty') } };
  await expect(runAgent(recorder, { ...request, runtime })).rejects.toThrow(
    expect.objectContaining({
      message: 'The coder agent could not start: codex was not found on PATH.',
    }),
  );
});

test('a user whose codex agent times out while its command runs gets that command killed too', async (t) => {
  const { recorder, request } = await codex(t, [
    command('echo $$ > command.pid; exec sleep 600'),
    text('done'),
  ]);
  await expect(runAgent(recorder, { ...request, timeoutMs: 4_000 })).rejects.toThrow(
    expect.objectContaining({ message: 'The coder agent did not finish in 4000 ms.' }),
  );
  const pid = Number(await readFile(join(request.cwd, 'command.pid'), 'utf8'));
  t.onTestFinished(() => {
    if (alive(pid)) {
      process.kill(pid, 'SIGKILL');
    }
  });
  await until(() => !alive(pid), 'the command of the timed-out codex agent to end');
});

test('a user whose codex agent gets a model error with the marker 429 gets the account error rate_limit and a wait-and-retry', async (t) => {
  const { recorder, request } = await codex(t, [{ error: 'Error 429: too many' }]);
  const failure = await runAgent(recorder, request).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect((failure as Error).message).toMatch(
    /^The coder agent failed with the account error rate_limit: .*Error/,
  );
  expect(passesWithTime(failure)).toBe(true);
});

test('a user whose codex agent gets a model error with the marker rate limit gets the account error rate_limit and a wait-and-retry', async (t) => {
  const { recorder, request } = await codex(t, [{ error: 'Rate limit reached' }]);
  const failure = await runAgent(recorder, request).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect((failure as Error).message).toMatch(
    /^The coder agent failed with the account error rate_limit: .*Rate/,
  );
  expect(passesWithTime(failure)).toBe(true);
});

test('a user whose codex agent gets a model error with the marker quota gets the account error rate_limit and a wait-and-retry', async (t) => {
  const { recorder, request } = await codex(t, [{ error: 'You exceeded your current quota' }]);
  const failure = await runAgent(recorder, request).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect((failure as Error).message).toMatch(
    /^The coder agent failed with the account error rate_limit: .*You/,
  );
  expect(passesWithTime(failure)).toBe(true);
});

test('a user whose codex agent gets a model error with the marker usage limit gets the account error rate_limit and a wait-and-retry', async (t) => {
  const { recorder, request } = await codex(t, [{ error: 'The usage limit has been reached' }]);
  const failure = await runAgent(recorder, request).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect((failure as Error).message).toMatch(
    /^The coder agent failed with the account error rate_limit: .*The usage/,
  );
  expect(passesWithTime(failure)).toBe(true);
});

test('a user whose codex agent gets a model error with the marker overloaded gets the account error overloaded and a wait-and-retry', async (t) => {
  const { recorder, request } = await codex(t, [{ error: 'Overloaded, try later' }]);
  const failure = await runAgent(recorder, request).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect((failure as Error).message).toMatch(
    /^The coder agent failed with the account error overloaded: .*Overloaded,/,
  );
  expect(passesWithTime(failure)).toBe(true);
});

test('a user whose codex agent gets a model error with the marker 529 gets the account error overloaded and a wait-and-retry', async (t) => {
  const { recorder, request } = await codex(t, [{ error: 'Error 529 from API' }]);
  const failure = await runAgent(recorder, request).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect((failure as Error).message).toMatch(
    /^The coder agent failed with the account error overloaded: .*Error/,
  );
  expect(passesWithTime(failure)).toBe(true);
});
