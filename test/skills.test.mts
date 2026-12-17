import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { repository } from './helpers.mts';
import { tempDir } from './temp-dir.mts';

const CLI = fileURLToPath(new URL('../src/cli.mts', import.meta.url));
const SKILLS = fileURLToPath(new URL('../skills/', import.meta.url));
const TERMINAL_STDIN = '--import=data:text/javascript,process.stdin.isTTY=true';
const ANSWERS = 'true\ntrue\ntrue\ntrue\ntrue\n';

function preload(source: string): string {
  return `--import=data:text/javascript,${encodeURIComponent(source)}`;
}

function initCommand(
  t: TestContext,
  root: string,
  home: string,
  imports: string[] = [],
  env: NodeJS.ProcessEnv = process.env,
) {
  const child = spawn(
    process.execPath,
    [TERMINAL_STDIN, ...imports, CLI, 'init', '--scope', 'user'],
    {
      cwd: root,
      env: { ...process.env, ...env, HOME: home },
    },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  child.stdin?.end(ANSWERS);
  const exited = new Promise<number | null>((resolve) => child.on('exit', resolve));
  t.after(() => child.kill('SIGKILL'));
  return { child, exited, stdout: () => stdout, stderr: () => stderr };
}

async function assertShipped(folder: string, name: string): Promise<void> {
  const files = await readdir(join(SKILLS, name));
  assert.deepEqual((await readdir(folder)).sort(), files.sort());
  for (const file of files) {
    assert.equal(
      await readFile(join(folder, file), 'utf8'),
      await readFile(join(SKILLS, name, file), 'utf8'),
    );
  }
}

const CONCURRENT_CP = `
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const realCp = fs.cp;
const dir = process.env.SKILL_BARRIER;
let calls = 0;
const count = async (prefix) => {
  const names = await fs.readdir(dir);
  return names.filter((name) => name.startsWith(prefix)).length;
};
const wait = async (prefix, total) => {
  for (let tries = 0; tries < 5000; tries += 1) {
    if ((await count(prefix)) >= total) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error('timed out waiting for ' + prefix);
};
fs.cp = async (...args) => {
  calls += 1;
  if (calls !== 1) {
    return realCp(...args);
  }
  await fs.writeFile(dir + '/1.a-' + process.pid, '');
  await wait('1.a-', 2);
  const result = await realCp(...args);
  await fs.writeFile(dir + '/1.b-' + process.pid, '');
  await wait('1.b-', 2);
  return result;
};
syncBuiltinESMExports();
`;

test('two users who run init --scope user at the same time in one home get exit code 0 for both, each skill installed and no temporary folders left', async (t) => {
  const home = await tempDir();
  const barrier = await tempDir();
  const imports = [preload(CONCURRENT_CP)];
  const env = { SKILL_BARRIER: barrier };
  const first = initCommand(t, await repository(), home, imports, env);
  const second = initCommand(t, await repository(), home, imports, env);
  assert.equal(await first.exited, 0, first.stderr());
  assert.equal(await second.exited, 0, second.stderr());
  for (const parent of ['.claude', '.agents']) {
    const folder = join(home, parent, 'skills');
    assert.deepEqual((await readdir(folder)).sort(), ['answer-hand-over', 'create-issue']);
    await assertShipped(join(folder, 'create-issue'), 'create-issue');
    await assertShipped(join(folder, 'answer-hand-over'), 'answer-hand-over');
  }
  for (const parent of ['.claude', '.agents']) {
    assert.deepEqual(await readdir(join(home, parent)), ['skills']);
  }
});

const FAIL_COPY = `
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const realCp = fs.cp;
fs.cp = async (from, to, ...rest) => {
  if (String(to).endsWith('/create-issue')) {
    await fs.mkdir(to, { recursive: true });
    await fs.writeFile(to + '/SKILL.md', 'half\\n');
    throw Object.assign(new Error('EIO: i/o error, cp'), { code: 'EIO' });
  }
  return realCp(from, to, ...rest);
};
syncBuiltinESMExports();
`;

const INTERRUPT_COPY = `
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
const realCp = fs.cp;
let killed = false;
fs.cp = async (from, to, ...rest) => {
  const result = await realCp(from, to, ...rest);
  if (!killed && String(from).endsWith('/create-issue')) {
    killed = true;
    process.kill(process.pid, 'SIGKILL');
  }
  return result;
};
syncBuiltinESMExports();
`;

test('a user who runs init --scope user when copying the new skill fails keeps the previous skill in place, has no temporary folder left and gets an error and exit code 1', async (t) => {
  const home = await tempDir();
  const folder = join(home, '.claude', 'skills');
  const target = join(folder, 'create-issue');
  await mkdir(target, { recursive: true });
  await writeFile(join(target, '.next-issue-skill'), 'next-issue\n');
  await writeFile(join(target, 'SKILL.md'), 'old\n');
  const started = initCommand(t, await repository(), home, [preload(FAIL_COPY)]);
  assert.equal(await started.exited, 1);
  assert.match(started.stderr(), /^EIO/m);
  assert.deepEqual(await readdir(folder), ['create-issue']);
  assert.deepEqual((await readdir(target)).sort(), ['.next-issue-skill', 'SKILL.md']);
  assert.equal(await readFile(join(target, 'SKILL.md'), 'utf8'), 'old\n');
  assert.deepEqual(await readdir(join(home, '.claude')), ['skills']);
});

test('a user whose init --scope user is killed after staging the new skill keeps the previous skill, and the next init removes the leftover staging folder', async (t) => {
  const home = await tempDir();
  const folder = join(home, '.claude', 'skills');
  const target = join(folder, 'create-issue');
  await mkdir(target, { recursive: true });
  await writeFile(join(target, '.next-issue-skill'), 'next-issue\n');
  await writeFile(join(target, 'SKILL.md'), 'old\n');
  const started = initCommand(t, await repository(), home, [preload(INTERRUPT_COPY)]);
  assert.equal(await started.exited, null);
  assert.deepEqual((await readdir(target)).sort(), ['.next-issue-skill', 'SKILL.md']);
  assert.equal(await readFile(join(target, 'SKILL.md'), 'utf8'), 'old\n');
  const leftover = (await readdir(join(home, '.claude'))).filter((name) =>
    name.startsWith('next-issue-skill-'),
  );
  assert.equal(leftover.length, 1);
  const retry = initCommand(t, await repository(), home);
  assert.equal(await retry.exited, 0, retry.stderr());
  assert.deepEqual(await readdir(join(home, '.claude')), ['skills']);
  await assertShipped(target, 'create-issue');
});
