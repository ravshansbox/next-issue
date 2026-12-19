import assert from 'node:assert/strict';
import { access, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { REVIEWING, runAgent, toolFields } from '../src/worker/agents.mts';
import { runChildren, stopRunChildren, withRunChildren } from '../src/shared/children.mts';
import { Recorder } from '../src/worker/observe.mts';
import { addSkill, fakeClaude, type Step, text, toolUse } from './fake-claude.mts';
import { until } from './helpers.mts';
import { logRecords } from './log-records.mts';

async function claude(t: TestContext, steps: Step[] = []) {
  const fake = await fakeClaude(steps);
  t.after(fake.close);
  return { ...fake, steps };
}

const NO_CREDIT = 'Your credit balance is too low to access the Anthropic API.';

const slow = (): Step => text('word '.repeat(3000), 20);

const slowAfter =
  (asked: () => void): Step =>
  () => {
    asked();
    return text('word '.repeat(3000), 20);
  };

test('an agent that reads a file inside its folder has the path logged relative to that folder', async (t) => {
  const { recorder, request, steps } = await claude(t);
  steps.push(toolUse('Read', { file_path: join(request.cwd, 'note.txt') }), text('done'));
  await runAgent(recorder, request);
  const tool = (await logRecords(recorder)).find((record) => record.kind === 'tool')!;
  assert.equal(tool.tool, 'Read');
  assert.equal(tool.path, 'note.txt');
});

test('an agent that calls Read, Write, Edit, Grep, Glob or NotebookEdit has the path logged relative to its folder', () => {
  for (const name of ['Read', 'Write', 'Edit']) {
    assert.deepEqual(toolFields(name, { file_path: '/work/src/a.mts' }, '/work'), {
      tool: name,
      path: 'src/a.mts',
    });
  }
  for (const name of ['Grep', 'Glob']) {
    assert.deepEqual(toolFields(name, { pattern: 'x', path: '/work/src' }, '/work'), {
      tool: name,
      path: 'src',
    });
  }
  assert.deepEqual(toolFields('NotebookEdit', { notebook_path: '/work/a.ipynb' }, '/work'), {
    tool: 'NotebookEdit',
    path: 'a.ipynb',
  });
  assert.deepEqual(toolFields('Glob', { path: '/work' }, '/work'), { tool: 'Glob', path: '.' });
});

test('an agent that reads a file outside its folder has the path logged as it passed it', () => {
  assert.deepEqual(toolFields('Read', { file_path: '/tmp/a.mts' }, '/work'), {
    tool: 'Read',
    path: '/tmp/a.mts',
  });
  assert.deepEqual(toolFields('Read', { file_path: '../other/a.mts' }, '/work'), {
    tool: 'Read',
    path: '../other/a.mts',
  });
});

test('an agent tool call without a path text logs only the tool name', () => {
  assert.deepEqual(toolFields('Read', {}, '/work'), { tool: 'Read' });
  assert.deepEqual(toolFields('Read', { file_path: 12 }, '/work'), { tool: 'Read' });
  assert.deepEqual(toolFields('mark', { file_path: '/work/a' }, '/work'), { tool: 'mark' });
  assert.deepEqual(toolFields('Bash', { command: 'ls', file_path: '/work/a' }, '/work'), {
    tool: 'Bash',
    command: 'ls',
  });
});

test('a Bash call without command text records only its name', () => {
  assert.deepEqual(toolFields('Bash', {}, '/work'), { tool: 'Bash' });
  assert.deepEqual(toolFields('Bash', { command: 12 }, '/work'), { tool: 'Bash' });
  assert.deepEqual(toolFields('Bash', null, '/work'), { tool: 'Bash' });
  assert.deepEqual(toolFields('Bash', 'npm test', '/work'), { tool: 'Bash' });
});

test('an implementer gets the skills of its repository', async (t) => {
  const { recorder, request, bodies } = await claude(t, [text('done')]);
  await addSkill(join(request.cwd, '.claude', 'skills'), 'project-skill');
  await runAgent(recorder, request);
  assert.match(bodies[0]!, /project-skill/);
});

test('an agent runs git without optional locks', async (t) => {
  const { recorder, request, steps } = await claude(t);
  const mark = join(request.cwd, 'mark');
  steps.push(
    toolUse('Bash', { command: `printf %s "$GIT_OPTIONAL_LOCKS" > ${mark}` }),
    text('done'),
  );
  await runAgent(recorder, request);
  assert.equal(await readFile(mark, 'utf8'), '0');
});

test('a reviewer that calls the Write tool writes the file like an implementer', async (t) => {
  const { recorder, request, steps } = await claude(t);
  steps.push(
    toolUse('Write', { file_path: join(request.cwd, 'note.txt'), content: 'hi' }),
    text('done'),
  );
  await runAgent(recorder, { ...request, profile: REVIEWING });
  assert.equal(await readFile(join(request.cwd, 'note.txt'), 'utf8'), 'hi');
});

test('an implementer that calls the Write tool writes the file', async (t) => {
  const { recorder, request, steps } = await claude(t);
  steps.push(
    toolUse('Write', { file_path: join(request.cwd, 'note.txt'), content: 'hi' }),
    text('done'),
  );
  await runAgent(recorder, request);
  assert.equal(await readFile(join(request.cwd, 'note.txt'), 'utf8'), 'hi');
});

test('the worker gets the last text, the tool calls and the model of an agent', async (t) => {
  const { recorder, request } = await claude(t, [
    toolUse('Bash', { command: 'ls' }),
    text('  commit: fix: the thing  '),
  ]);
  const result = await runAgent(recorder, request);
  assert.equal(result.text, 'commit: fix: the thing');
  assert.equal(result.toolCalls, 1);
  assert.equal(result.turns, 2);
  assert.equal(result.model, request.model);
  assert.ok(result.usage.total > 0);
});

test('a user who runs an agent sees its events but not its text in the output of the recorder', async (t) => {
  const { request } = await claude(t, [text('agent says hello')]);
  let output = '';
  const recorder = await Recorder.create(request.cwd, undefined, undefined, (value) => {
    output += value;
  });
  await runAgent(recorder, request);
  assert.match(output, /\.usage /);
  assert.doesNotMatch(output, /agent says hello/);
});

test('the worker records a usage event without a cost for an agent', async (t) => {
  const { recorder, request } = await claude(t, [text('done')]);
  const result = await runAgent(recorder, request);
  const usage = (await logRecords(recorder)).find((record) => record.kind === 'usage')!;
  assert.equal(usage.role, request.name);
  assert.equal(usage.turns, 1);
  assert.equal(usage.toolCalls, 0);
  assert.equal(usage.model, request.model);
  assert.equal(usage.session, result.sessionId);
  assert.ok(Number(usage.total) > 0);
  assert.equal('costUsd' in usage, false);
});

test('the worker saves the session of an agent next to the run log', async (t) => {
  const { recorder, request } = await claude(t, [toolUse('Bash', { command: 'ls' }), text('done')]);
  const result = await runAgent(recorder, request);
  const dir = join(recorder.logFile.replace(/\.jsonl$/, ''), 'sessions');
  const files = await readdir(dir);
  assert.equal(files.length, 1);
  const saved = await readFile(join(dir, files[0]!), 'utf8');
  assert.ok(saved.includes(result.sessionId!));
  assert.ok(saved.includes('"Bash"'));
});

test('the worker returns the result of an agent and logs the error when the session cannot be saved', async (t) => {
  const { recorder, request } = await claude(t, [text('done')]);
  await mkdir(join(recorder.sessionDir, '..'), { recursive: true });
  await writeFile(recorder.sessionDir, '');
  const result = await runAgent(recorder, request);
  assert.equal(result.text, 'done');
  const records = await logRecords(recorder);
  assert.ok(records.some((record) => record.kind === 'session.fail'));
  assert.ok(records.some((record) => record.kind === 'usage'));
});

test('the worker reports an account error of an agent when the session cannot be saved', async (t) => {
  const { recorder, request } = await claude(t, [{ error: NO_CREDIT }]);
  await mkdir(join(recorder.sessionDir, '..'), { recursive: true });
  await writeFile(recorder.sessionDir, '');
  await assert.rejects(runAgent(recorder, request), {
    message: /^The coder agent failed with the account error billing_error/,
  });
});

test('the worker reports the error when the model of an agent fails', async (t) => {
  const { recorder, request } = await claude(t, [{ error: 'no credit' }]);
  await assert.rejects(runAgent(recorder, request), /^Error: The coder agent failed: .*no credit/);
});

test('the worker reports the role and the error value when an agent fails for an account reason', async (t) => {
  const { recorder, request } = await claude(t, [{ error: NO_CREDIT }]);
  await assert.rejects(runAgent(recorder, request), {
    message:
      /^The coder agent failed with the account error billing_error: Credit balance is too low/,
  });
});

test('the worker reports an agent that fails with the error invalid_request as a plain agent failure', async (t) => {
  const { recorder, request } = await claude(t, [
    { error: 'prompt is too long: 250000 tokens > 200000 maximum' },
  ]);
  await assert.rejects(runAgent(recorder, request), {
    message: /^The coder agent failed: Prompt is too long/,
  });
});

test('a user who stops a run now while an agent starts gets no agent turn, only a stopped run', async (t) => {
  const { recorder, request, bodies } = await claude(t, [text('done')]);
  const children = runChildren();
  const running = withRunChildren(children, () => runAgent(recorder, request));
  setTimeout(() => stopRunChildren(children), 10);
  await assert.rejects(running, { message: 'The run stopped.' });
  assert.equal(bodies.length, 0);
});

async function assertFailedUsage(
  recorder: Recorder,
  request: { name: string; model: string },
): Promise<void> {
  const usages = (await logRecords(recorder)).filter((record) => record.kind === 'usage');
  assert.equal(usages.length, 1);
  const usage = usages[0]!;
  assert.equal(usage.role, request.name);
  assert.equal(usage.turns, 1);
  assert.equal(usage.toolCalls, 1);
  assert.equal(usage.model, request.model);
  assert.equal(typeof usage.session, 'string');
  assert.ok(Number(usage.total) > 0);
  const summary = recorder.summary();
  assert.equal(summary.roles[request.name]?.calls, 1);
  assert.equal(summary.total.total, usage.total);
}

test('a user whose agent times out sees a usage event and summary totals with the tokens it spent', async (t) => {
  const { recorder, request } = await claude(t, [toolUse('Bash', { command: 'ls' }), slow()]);
  await assert.rejects(runAgent(recorder, { ...request, timeoutMs: 4_000 }), {
    message: 'The coder agent did not finish in 4000 ms.',
  });
  await assertFailedUsage(recorder, request);
});

test('a user whose agent model fails sees a usage event and summary totals with the tokens it spent', async (t) => {
  const { recorder, request } = await claude(t, [
    toolUse('Bash', { command: 'ls' }),
    { error: 'no credit' },
  ]);
  await assert.rejects(runAgent(recorder, request), /The coder agent failed/);
  await assertFailedUsage(recorder, request);
});

test('a user whose agent fails for an account reason sees a usage event and summary totals with the tokens it spent', async (t) => {
  const { recorder, request } = await claude(t, [
    toolUse('Bash', { command: 'ls' }),
    { error: NO_CREDIT },
  ]);
  await assert.rejects(runAgent(recorder, request), /account error billing_error/);
  await assertFailedUsage(recorder, request);
});

test('a user who stops a run now while an agent runs sees a usage event and summary totals with the tokens it spent', async (t) => {
  const children = runChildren();
  const { recorder, request } = await claude(t, [
    toolUse('Bash', { command: 'ls' }),
    slowAfter(() => stopRunChildren(children)),
  ]);
  const running = withRunChildren(children, () => runAgent(recorder, request));
  await assert.rejects(running, { message: 'The run stopped.' });
  await assertFailedUsage(recorder, request);
});

test('a user whose agent succeeds sees exactly one usage event', async (t) => {
  const { recorder, request } = await claude(t, [text('done')]);
  await runAgent(recorder, request);
  const usages = (await logRecords(recorder)).filter((record) => record.kind === 'usage');
  assert.equal(usages.length, 1);
  assert.equal(recorder.summary().roles[request.name]?.calls, 1);
});

test('a user who sets a model in the old provider/model form gets an error that asks for a Claude model ID', async (t) => {
  const { recorder, request, bodies } = await claude(t, [text('done')]);
  await assert.rejects(runAgent(recorder, { ...request, model: 'anthropic/opus' }), {
    message: 'The model anthropic/opus is not a Claude model ID. Use an ID such as opus.',
  });
  assert.equal(bodies.length, 0);
});

test('a user who sets a model with a thinking level sees claude run with the model and that effort', async (t) => {
  const { recorder, request, bodies } = await claude(t, [text('done')]);
  const result = await runAgent(recorder, { ...request, model: 'opus:max' });
  assert.equal(result.model, 'opus');
  const body = JSON.parse(bodies[0]!) as { output_config?: { effort?: string } };
  assert.equal(body.output_config?.effort, 'max');
});

test('a user who sets a thinking level that claude does not support gets an error that names the level and claude', async (t) => {
  const { recorder, request, bodies } = await claude(t, [text('done')]);
  await assert.rejects(runAgent(recorder, { ...request, model: 'opus:minimal' }), {
    message:
      'The thinking level minimal of the model opus:minimal is not supported by claude. Use one of: low, medium, high, xhigh, max.',
  });
  assert.equal(bodies.length, 0);
});

test('a user without claude on PATH gets an agent error that says claude was not found', async (t) => {
  const { recorder, request } = await claude(t);
  const runtime = { env: { ...request.runtime.env, PATH: join(request.cwd, 'empty') } };
  await assert.rejects(runAgent(recorder, { ...request, runtime }), {
    message: /claude was not found/,
  });
});

test('a user whose claude exits with an error code and no reported failure gets an agent error with that code', async (t) => {
  const { recorder, request } = await claude(t);
  const bin = join(request.cwd, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'claude'), '#!/bin/sh\nexit 3\n', { mode: 0o755 });
  const runtime = { env: { ...request.runtime.env, PATH: `${bin}:${process.env.PATH}` } };
  await assert.rejects(runAgent(recorder, { ...request, runtime }), {
    message: 'The coder agent failed: claude exited with code 3.',
  });
});

test('a user whose claude exits with an error code and a stderr message gets that message in the agent error', async (t) => {
  const { recorder, request } = await claude(t);
  const bin = join(request.cwd, 'bin');
  await mkdir(bin);
  await writeFile(
    join(bin, 'claude'),
    '#!/bin/sh\necho "login failed: session expired" >&2\nexit 3\n',
    {
      mode: 0o755,
    },
  );
  const runtime = { env: { ...request.runtime.env, PATH: `${bin}:${process.env.PATH}` } };
  await assert.rejects(runAgent(recorder, { ...request, runtime }), {
    message: 'The coder agent failed: claude exited with code 3: login failed: session expired.',
  });
});

test('a user whose claude writes a long stderr gets only the bounded tail in the agent error', async (t) => {
  const { recorder, request } = await claude(t);
  const bin = join(request.cwd, 'bin');
  await mkdir(bin);
  await writeFile(
    join(bin, 'claude'),
    "#!/usr/bin/env node\nprocess.stderr.write('START' + 'x'.repeat(10000) + 'END');\nprocess.exit(3);\n",
    { mode: 0o755 },
  );
  const runtime = { env: { ...request.runtime.env, PATH: `${bin}:${process.env.PATH}` } };
  let message = '';
  await assert.rejects(runAgent(recorder, { ...request, runtime }), (error: Error) => {
    message = error.message;
    return true;
  });
  assert.match(message, /^The coder agent failed: claude exited with code 3: /);
  assert.ok(message.includes('END'));
  assert.ok(!message.includes('START'));
  assert.ok(message.length < 2500);
});

async function claudeThatPrints(t: TestContext, line: string) {
  const { recorder, request } = await claude(t);
  const bin = join(request.cwd, 'bin');
  const marker = join(request.cwd, 'marker');
  await mkdir(bin);
  await writeFile(join(bin, 'claude'), `#!/bin/sh\necho '${line}'\nsleep 1\ntouch '${marker}'\n`, {
    mode: 0o755,
  });
  const runtime = {
    env: { ...request.runtime.env, PATH: `${bin}:${process.env.PATH}` },
  };
  return { recorder, request: { ...request, runtime }, marker };
}

async function assertNeverWrites(marker: string) {
  await new Promise((resolve) => setTimeout(resolve, 2000));
  await assert.rejects(access(marker), { code: 'ENOENT' });
}

test('a user whose claude prints a line that is not JSON gets the parse error and the agent is killed', async (t) => {
  const { recorder, request, marker } = await claudeThatPrints(t, 'not json');
  await assert.rejects(runAgent(recorder, request), {
    name: 'SyntaxError',
    message: `Unexpected token 'o', "not json" is not valid JSON`,
  });
  await assertNeverWrites(marker);
});

test('a user whose claude prints a result without modelUsage gets the shape error and the agent is killed', async (t) => {
  const { recorder, request, marker } = await claudeThatPrints(
    t,
    '{"type":"result","subtype":"success","is_error":false,"result":"done"}',
  );
  await assert.rejects(runAgent(recorder, request), {
    name: 'TypeError',
    message: 'Cannot convert undefined or null to object',
  });
  await assertNeverWrites(marker);
});

test('a user whose claude agent exits inside its deadline gets the result even when the drain crosses the deadline', async (t) => {
  const { recorder, request } = await claude(t);
  const bin = join(request.cwd, 'bin');
  const pidFile = join(request.cwd, 'claude.pid');
  const grouped = join(request.cwd, 'grouped');
  await mkdir(bin);
  await writeFile(
    join(bin, 'claude'),
    [
      '#!/bin/sh',
      `echo $$ > '${pidFile}'`,
      `echo '{"type":"result","subtype":"success","is_error":false,"result":"done","modelUsage":{}}'`,
      `python3 -c 'import os, time; os.setpgrp(); open("${grouped}", "w").close(); time.sleep(2)' >/dev/null &`,
      `while [ ! -e '${grouped}' ]; do sleep 0.01; done`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const runtime = { env: { ...request.runtime.env, PATH: `${bin}:${process.env.PATH}` } };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const running = runAgent(recorder, { ...request, runtime, timeoutMs: 1_000 });
  t.mock.timers.tick(900);
  let pid: number | undefined;
  while (pid === undefined || alive(pid)) {
    await new Promise((resolve) => setImmediate(resolve));
    pid ??= Number(await readFile(pidFile, 'utf8').catch(() => '')) || undefined;
  }
  t.mock.timers.tick(300);
  assert.equal((await running).text, 'done');
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('a user whose claude agent times out while its command runs gets that command killed too', async (t) => {
  const { recorder, request } = await claude(t, [
    toolUse('Bash', { command: 'echo $$ > command.pid; exec sleep 600' }),
    text('done'),
  ]);
  await assert.rejects(runAgent(recorder, { ...request, timeoutMs: 6_000 }), {
    message: 'The coder agent did not finish in 6000 ms.',
  });
  const pid = Number(await readFile(join(request.cwd, 'command.pid'), 'utf8'));
  t.after(() => {
    if (alive(pid)) {
      process.kill(pid, 'SIGKILL');
    }
  });
  await until(() => !alive(pid), 'the command of the timed-out claude agent to end');
});

async function settlesWithin<T>(pending: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`still running after ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function claudeLeavingBackground(
  t: TestContext,
  hold: 'stdout' | 'stderr',
  body: string,
  code: number,
) {
  const { recorder, request } = await claude(t);
  const bin = join(request.cwd, 'bin');
  const pidFile = join(request.cwd, 'background.pid');
  const stdio =
    hold === 'stderr' ? "['ignore', 'ignore', 'inherit']" : "['ignore', 'inherit', 'ignore']";
  await mkdir(bin);
  await writeFile(
    join(bin, 'claude'),
    `#!/usr/bin/env node
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const background = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
  stdio: ${stdio},
});
fs.writeFileSync(${JSON.stringify(pidFile)}, String(background.pid));
${body}
process.exit(${code});
`,
    { mode: 0o755 },
  );
  t.after(async () => {
    const pid = Number(await readFile(pidFile, 'utf8').catch(() => '0'));
    if (pid > 0 && alive(pid)) {
      process.kill(pid, 'SIGKILL');
    }
  });
  const runtime = { env: { ...request.runtime.env, PATH: `${bin}:${process.env.PATH}` } };
  return { recorder, request: { ...request, runtime }, pidFile };
}

const BACKGROUND_RESULT = `process.stdout.write(JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'done',
  modelUsage: {},
}) + '\\n');`;

test('a user whose claude exits while a background process holds stderr open gets the agent result and the background process killed', async (t) => {
  const { recorder, request, pidFile } = await claudeLeavingBackground(
    t,
    'stderr',
    BACKGROUND_RESULT,
    0,
  );
  const result = await settlesWithin(runAgent(recorder, request), 1000);
  assert.equal(result.text, 'done');
  const pid = Number(await readFile(pidFile, 'utf8'));
  await until(() => !alive(pid), 'the background process of the exited claude agent to end');
});

test('a user whose claude exits while a background process holds stdout open gets the agent result and the background process killed', async (t) => {
  const { recorder, request, pidFile } = await claudeLeavingBackground(
    t,
    'stdout',
    BACKGROUND_RESULT,
    0,
  );
  const result = await settlesWithin(runAgent(recorder, request), 1000);
  assert.equal(result.text, 'done');
  const pid = Number(await readFile(pidFile, 'utf8'));
  await until(() => !alive(pid), 'the background process of the exited claude agent to end');
});

test('a user whose failed claude exits while a background process holds stderr open gets the stderr message in the agent error', async (t) => {
  const { recorder, request } = await claudeLeavingBackground(
    t,
    'stderr',
    `process.stderr.write('login failed: session expired');`,
    3,
  );
  await assert.rejects(settlesWithin(runAgent(recorder, request), 1000), {
    message: 'The coder agent failed: claude exited with code 3: login failed: session expired.',
  });
});
