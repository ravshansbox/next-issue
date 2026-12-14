import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { runChildren, stopRunChildren, withRunChildren } from '../src/shared/children.mts';
import { passesWithTime, REVIEWING, runAgent } from '../src/worker/agents.mts';
import { fakeClaudeForOmp, type Step, text, toolUse } from './fake-claude.mts';
import { until } from './helpers.mts';
import { logRecords } from './log-records.mts';

type Body = {
  model: string;
  messages: Array<{ role: string; content: Array<{ type: string; text?: string }> }>;
  tools: Array<{ name: string }>;
};

const MODEL = 'anthropic/claude-opus-4-5';

async function omp(t: TestContext, steps: Step[] = []) {
  const fake = await fakeClaudeForOmp(steps);
  t.after(fake.close);
  return {
    ...fake,
    request: { ...fake.request, model: MODEL },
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

const SAVE_OMP_PID = toolUse('bash', { command: 'echo $$ > omp.pid' });

const slow = (): Step => text('word '.repeat(3000), 20);

async function ompPid(cwd: string): Promise<number> {
  return Number(await readFile(join(cwd, 'omp.pid'), 'utf8'));
}

test('the worker runs an omp agent with the model, the prompt and no saved omp session', async (t) => {
  const { recorder, request, sent, agentDir } = await omp(t, [text('done')]);
  await runAgent(recorder, request);
  const [body] = sent();
  assert.equal(body?.model, 'claude-opus-4-5');
  assert.ok(body?.messages[0]?.content.some((block) => block.text === 'hi'));
  assert.equal(existsSync(join(agentDir, 'sessions')), false);
});

test('the worker runs an omp reviewer with only the read, bash, grep and glob tools', async (t) => {
  const { recorder, request, sent } = await omp(t, [text('done')]);
  await runAgent(recorder, { ...request, profile: REVIEWING });
  const tools = sent()[0]?.tools.map((tool) => tool.name);
  assert.deepEqual(tools?.toSorted(), ['bash', 'glob', 'grep', 'read']);
});

test('the worker runs an omp implementer or hunter with the write and edit tools of omp', async (t) => {
  const { recorder, request, sent } = await omp(t, [text('done')]);
  await runAgent(recorder, request);
  const tools = sent()[0]?.tools.map((tool) => tool.name);
  assert.ok(tools?.includes('write'));
  assert.ok(tools?.includes('edit'));
});

test('the worker gets the text of the last assistant message, the tool calls, the turns and the model of an omp agent', async (t) => {
  const { recorder, request } = await omp(t, [
    toolUse('bash', { command: 'ls' }),
    text('  commit: fix: the thing  '),
  ]);
  const result = await runAgent(recorder, request);
  assert.equal(result.text, 'commit: fix: the thing');
  assert.equal(result.toolCalls, 1);
  assert.equal(result.turns, 2);
  assert.equal(result.model, MODEL);
  assert.equal(typeof result.sessionId, 'string');
  assert.equal(result.usage.input + result.usage.cacheRead > 0, true);
  assert.equal(result.usage.output, 10);
});

test('a user who runs an omp agent sees a tool event for each tool it starts and a tool.error event for each tool that fails', async (t) => {
  const { recorder, request } = await omp(t, [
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

test('a user whose omp agent gets an error from its model gets the agent failed with the error message and no wait-and-retry', async (t) => {
  const { recorder, request } = await omp(t, [{ error: 'omp says no' }]);
  const failure = await runAgent(recorder, request).then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.match((failure as Error).message, /^The coder agent failed: .*omp says no/);
  assert.equal(passesWithTime(failure), false);
});

test('a user whose omp agent aborts its model reply gets the agent failed with the abort message and no wait-and-retry', async (t) => {
  const { recorder, request, agentDir } = await omp(t, [slow()]);
  await mkdir(join(agentDir, 'extensions'));
  await writeFile(
    join(agentDir, 'extensions', 'abort.ts'),
    'export default function (pi) { pi.on("message_update", (_event, ctx) => ctx.abort()); }\n',
  );
  const failure = await runAgent(recorder, request).then(
    () => undefined,
    (error: unknown) => error,
  );
  assert.equal((failure as Error).message, 'The coder agent failed: Interrupted by user');
  assert.equal(passesWithTime(failure), false);
});

test('a user whose omp agent times out gets a timeout error and the omp process killed', async (t) => {
  const { recorder, request } = await omp(t, [SAVE_OMP_PID, slow()]);
  await assert.rejects(runAgent(recorder, { ...request, timeoutMs: 4_000 }), {
    message: 'The coder agent did not finish in 4000 ms.',
  });
  assert.equal(alive(await ompPid(request.cwd)), false);
});

test('a user who stops a run now while an omp agent runs gets a stopped run and the omp process killed', async (t) => {
  const { recorder, request } = await omp(t, [SAVE_OMP_PID, slow()]);
  const children = runChildren();
  const running = withRunChildren(children, () => runAgent(recorder, request));
  await until(() => existsSync(join(request.cwd, 'omp.pid')), 'omp to run its tool');
  stopRunChildren(children);
  await assert.rejects(running, { message: 'The run stopped.' });
  assert.equal(alive(await ompPid(request.cwd)), false);
});

test('the worker saves the session of an omp agent under the session folder of the run', async (t) => {
  const { recorder, request } = await omp(t, [toolUse('bash', { command: 'ls' }), text('done')]);
  const result = await runAgent(recorder, request);
  const dir = join(recorder.logFile.replace(/\.jsonl$/, ''), 'sessions');
  assert.deepEqual(await readdir(dir), [`${result.sessionId}.jsonl`]);
  const saved = await readFile(join(dir, `${result.sessionId}.jsonl`), 'utf8');
  assert.match(saved, /"tool_execution_start"/);
  assert.match(saved, /"message_end"/);
});

test('a user without omp on PATH gets an agent error that says omp was not found', async (t) => {
  const { recorder, request } = await omp(t);
  const runtime = { env: { ...request.runtime.env, PATH: join(request.cwd, 'empty') } };
  await assert.rejects(runAgent(recorder, { ...request, runtime }), {
    message: 'The coder agent could not start: omp was not found on PATH.',
  });
});

test('a user whose omp exits with an error code and a stderr message gets that message in the agent error', async (t) => {
  const { recorder, request, sent } = await omp(t);
  await assert.rejects(runAgent(recorder, { ...request, model: 'unknown/model' }), {
    message: /^The coder agent failed: omp exited with code \d+: Model "unknown\/model" not found/,
  });
  assert.equal(sent().length, 0);
});
