import { execFile } from 'node:child_process';
import { chmod, readdir, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';
import { tempDir } from './temp-dir.mts';

const WORKER = fileURLToPath(new URL('./fixtures/sleeping-agent.mts', import.meta.url));

const INIT = JSON.stringify({ type: 'system', subtype: 'init', model: 'opus', session_id: 's' });
const RESULT = JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'commit: fix: the thing',
  modelUsage: {},
});

async function agentRun(
  whileWorking: string,
  timeoutMs = 3_000,
): Promise<{ reply: string; files: string[] }> {
  const cwd = await tempDir();
  const cli = join(cwd, 'claude');
  await writeFile(
    cli,
    `#!/bin/sh\ncat > /dev/null\necho '${INIT}'\n${whileWorking}\nsleep 0.5\necho '${RESULT}'\n`,
  );
  await chmod(cli, 0o755);
  const { stdout } = await promisify(execFile)(process.execPath, [WORKER], {
    cwd,
    env: {
      ...process.env,
      AGENT_CWD: cwd,
      AGENT_TIMEOUT_MS: String(timeoutMs),
      PATH: `${cwd}${delimiter}${process.env.PATH}`,
    },
  });
  return { reply: stdout.trim(), files: await readdir(cwd) };
}

test('a user whose computer sleeps past the agent timeout gets the work of the agent after it wakes', async () => {
  const { reply } = await agentRun('kill -STOP $PPID; sleep 4; kill -CONT $PPID');

  expect(reply).toBe('commit: fix: the thing');
});

test('a user whose computer stays awake gets the work of an agent that ends before the timeout', async () => {
  const { reply } = await agentRun(':');

  expect(reply).toBe('commit: fix: the thing');
});

test('a user whose agent still runs after the computer wakes sees it time out once it has used the time left before the sleep', async () => {
  const { reply, files } = await agentRun(
    'sleep 4; kill -STOP $PPID; sleep 8; kill -CONT $PPID; sleep 0.3; touch ran-after-wake; sleep 4.5; touch ran-past-time-left; sleep 30',
    6_000,
  );

  expect(reply).toBe('The implementer agent did not finish in 6000 ms.');
  expect(files).toContain('ran-after-wake');
  expect(files).not.toContain('ran-past-time-left');
});
