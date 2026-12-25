import { execFile } from 'node:child_process';
import { readFile, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';
import { must } from '../src/shared/exec.mts';
import { repository } from './helpers.mts';
import { tempDir } from './temp-dir.mts';

const CLI = fileURLToPath(new URL('../src/cli.mts', import.meta.url));
const TERMINAL_STDIN = '--import=data:text/javascript,process.stdin.isTTY=true';

function init(root: string, home: string, bin: string, answers: string) {
  const started = promisify(execFile)(process.execPath, [TERMINAL_STDIN, CLI, 'init'], {
    cwd: root,
    env: { ...process.env, HOME: home, PATH: bin },
  });
  started.child.stdin?.end(answers);
  return started.then(
    ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
    (error: { code: number; stdout: string; stderr: string }) => error,
  );
}

test('a user without Python who runs init again to change the commands gets exit code 0, the new commands and the note that names the missing command', async () => {
  const root = await repository();
  const home = await tempDir();
  const bin = await tempDir();
  await symlink((await must('sh', ['-c', 'command -v git'])).trim(), join(bin, 'git'));
  const first = await init(root, home, bin, 'true\ntrue\ntrue\ntrue\ntrue\n\n');
  expect(first.code, first.stderr).toBe(0);

  const second = await init(root, home, bin, 'true\ntrue\ntrue\n\ntrue\n\n');

  const config = JSON.parse(await readFile(join(root, '.next-issue', 'config.json'), 'utf8'));
  expect(config.commands).not.toHaveProperty('lint');
  expect(second.code, second.stderr).toBe(0);
  expect(second.stdout).toMatch(/`start` needs the command lint/);
});
