import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { hasCode } from '../src/shared/errors.mts';
import { sleep } from './helpers.mts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const VITEST = fileURLToPath(new URL('../node_modules/vitest/vitest.mjs', import.meta.url));
const USAGE_CONFIG = fileURLToPath(
  new URL('./fixtures/temp-dir-vitest.config.mts', import.meta.url),
);
const UPGRADE_TEST =
  'a user who runs status against an older worker with a watch run going sees the upgrade scheduled in the same output and the worker schedules it';

type Outcome = { code: number | null; output: string };

function run(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): Promise<Outcome> {
  return new Promise((resolve) => {
    const child = spawn(command, args, options);
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    child.on('exit', (code) => resolve({ code, output }));
  });
}

function childEnv(extra: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...process.env, ...extra };
  for (const name of Object.keys(env)) {
    if (name.startsWith('VITEST')) {
      delete env[name];
    }
  }
  return env;
}

async function workspace(): Promise<string> {
  return mkdtemp(join('/tmp', 'ni-cleanup-'));
}

async function leakedProcesses(marker: string): Promise<{ pid: number; kind: string }[]> {
  const result = await run('ps', ['eww', '-ax', '-o', 'pid=,command='], {
    cwd: ROOT,
    env: process.env,
  });
  const needle = `LEAK_MARKER=${marker}`;
  return result.output.split('\n').flatMap((line) => {
    if (!line.includes(needle)) {
      return [];
    }
    const match = /^\s*(\d+)\s+.*cli\.mts (serve|daemon)\b/.exec(line);
    return match === null
      ? []
      : [{ pid: Number(match[1]), kind: match[2] === 'daemon' ? 'daemon' : 'serve' }];
  });
}

test('a test file that uses tempDir sees its temporary folders removed when the file finishes', async () => {
  const parent = await workspace();
  const temp = join(parent, 'tmp');
  const marker = join(parent, 'folder.txt');
  await mkdir(temp);
  try {
    const result = await run(
      process.execPath,
      [
        VITEST,
        'run',
        '--root',
        ROOT,
        '--config',
        USAGE_CONFIG,
        '--cache=false',
        '--fsModuleCache=false',
      ],
      { cwd: ROOT, env: childEnv({ TMPDIR: temp, TEMP_DIR_USE_OUTPUT: marker }) },
    );
    expect(result.code, result.output).toBe(0);
    const folder = await readFile(marker, 'utf8');
    expect(existsSync(folder), `temporary folder left by the test file: ${folder}`).toBe(false);
    expect((await readdir(temp)).filter((name) => name.startsWith('next-issue-'))).toStrictEqual(
      [],
    );
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('a standalone script that uses tempDir sees its temporary folder removed when the process exits', async () => {
  const parent = await workspace();
  const temp = join(parent, 'tmp');
  const marker = join(parent, 'folder.txt');
  await mkdir(temp);
  const tempDirModule = new URL('./temp-dir.mts', import.meta.url).href;
  const script = [
    "import { writeFileSync } from 'node:fs';",
    `import { tempDir } from ${JSON.stringify(tempDirModule)};`,
    'const folder = await tempDir();',
    `writeFileSync(${JSON.stringify(marker)}, folder);`,
  ].join('\n');
  try {
    const result = await run(process.execPath, ['--input-type=module', '--eval', script], {
      cwd: ROOT,
      env: childEnv({ TMPDIR: temp }),
    });
    expect(result.code, result.output).toBe(0);
    const folder = await readFile(marker, 'utf8');
    expect(existsSync(folder), `temporary folder left by the standalone script: ${folder}`).toBe(
      false,
    );
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('a test file whose older worker schedules an upgrade leaves no serve or daemon process alive when the file finishes', async () => {
  const parent = await workspace();
  const temp = join(parent, 'tmp');
  const marker = randomUUID();
  await mkdir(temp);
  try {
    const result = await run(
      process.execPath,
      [
        VITEST,
        'run',
        'test/start.test.mts',
        '-t',
        UPGRADE_TEST,
        '--cache=false',
        '--fsModuleCache=false',
      ],
      { cwd: ROOT, env: childEnv({ TMPDIR: temp, LEAK_MARKER: marker }) },
    );
    expect(result.code, result.output).toBe(0);
    let leaked = await leakedProcesses(marker);
    const deadline = Date.now() + 2_000;
    while (
      leaked.length > 0 &&
      !leaked.some(({ kind }) => kind === 'daemon') &&
      Date.now() < deadline
    ) {
      await sleep(50);
      leaked = await leakedProcesses(marker);
    }
    expect(
      leaked.map(({ pid, kind }) => `${kind} ${pid}`),
      'worker processes left by the test file',
    ).toStrictEqual([]);
  } finally {
    for (const { pid } of await leakedProcesses(marker).catch(() => [])) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch (error) {
        if (!hasCode(error, 'ESRCH')) {
          process.stderr.write(`could not kill leaked process ${pid}: ${String(error)}\n`);
        }
      }
    }
    await rm(parent, { recursive: true, force: true });
  }
});
