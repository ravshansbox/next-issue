import { execFile } from 'node:child_process';
import { chmod, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { CONFIG_FILE } from '../src/shared/config-fields.mts';
import { must } from '../src/shared/exec.mts';
import { repository, writeConfig } from './helpers.mts';
import { tempDir } from './temp-dir.mts';

const CLI = fileURLToPath(new URL('../src/cli.mts', import.meta.url));

const GLOBAL_PATH = '.config/next-issue/config.json';

async function pathWith(names: string[], mode = 0o755): Promise<string> {
  const git = await tempDir();
  const found = await must('sh', ['-c', 'command -v git'], { cwd: git });
  await symlink(found.trim(), join(git, 'git'));
  const directories = await Promise.all(
    names.map(async (name) => {
      const directory = await tempDir();
      await writeFile(join(directory, name), '#!/bin/sh\nexit 0\n');
      await chmod(join(directory, name), mode);
      return directory;
    }),
  );
  return [...directories, git].join(delimiter);
}

async function run(home: string, cwd: string, path: string, ...argv: string[]): Promise<string> {
  const { stdout } = await promisify(execFile)(process.execPath, [CLI, ...argv], {
    cwd,
    env: { ...process.env, HOME: home, PATH: path },
  });
  return stdout;
}

async function writeGlobal(home: string, fields: Record<string, unknown>): Promise<void> {
  await mkdir(dirname(join(home, GLOBAL_PATH)), { recursive: true });
  await writeFile(join(home, GLOBAL_PATH), JSON.stringify(fields));
}

const DETECTED = [
  { available: ['codex', 'claude', 'pi'], expected: 'pi' },
  { available: ['codex', 'claude'], expected: 'claude' },
  { available: ['codex'], expected: 'codex' },
];

for (const { available, expected } of DETECTED) {
  test(`a user with no cli configured and ${available.join(', ')} on PATH who runs get sees ${expected} with origin auto-detected`, async () => {
    const home = await tempDir();
    const root = await repository();
    const path = await pathWith(available);
    expect(await run(home, root, path, 'get', 'cli')).toBe(`${expected}\n`);
    expect(await run(home, root, path, 'get', '--show-origin', 'cli')).toBe(
      `auto-detected\tcli=${expected}\n`,
    );
    expect(JSON.parse(await run(home, root, path, 'get'))).toMatchObject({ cli: expected });
  });
}

test('a user who installs and removes agent CLIs sees each next get follow PATH, with no config file created or changed', async () => {
  const home = await tempDir();
  const root = await repository();
  const before = await readFile(join(root, CONFIG_FILE), 'utf8');
  for (const { available, expected } of [
    { available: ['codex'], expected: 'codex' },
    { available: ['codex', 'claude'], expected: 'claude' },
    { available: ['codex'], expected: 'codex' },
  ]) {
    expect(await run(home, root, await pathWith(available), 'get', 'cli')).toBe(`${expected}\n`);
  }
  expect(await readFile(join(root, CONFIG_FILE), 'utf8')).toBe(before);
  await expect(readFile(join(home, GLOBAL_PATH))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('a user whose PATH holds a pi file that is not executable and an executable codex gets codex', async () => {
  const path = [await pathWith(['pi'], 0o644), await pathWith(['codex'])].join(delimiter);
  expect(await run(await tempDir(), await repository(), path, 'get', 'cli')).toBe('codex\n');
});

for (const source of ['repository', 'global']) {
  test(`a user whose ${source} config names a CLI that is not installed sees get keep it with origin ${source}`, async () => {
    const home = await tempDir();
    const root = await repository();
    if (source === 'global') {
      await writeGlobal(home, { cli: 'codex' });
    } else {
      await writeConfig(root, { cli: 'codex' });
    }
    const path = await pathWith(['pi', 'claude']);
    expect(await run(home, root, path, 'get', '--show-origin', 'cli')).toBe(
      `${source}\tcli=codex\n`,
    );
  });
}

test('a user with no agent CLI on PATH can still read and change the configuration', async () => {
  const home = await tempDir();
  const root = await repository();
  const path = await pathWith([]);
  await run(home, root, path, 'set', 'concurrency', '2');
  await run(home, root, path, 'set', '-g', 'huntCap', '3');
  expect(await run(home, root, path, 'get', 'concurrency')).toBe('2\n');
  expect(await run(home, root, path, 'get', '-g', 'huntCap')).toBe('3\n');
  await expect(run(home, root, path, 'get')).resolves.toContain('"concurrency": 2');
  await expect(run(home, root, path, 'get', '--show-origin')).resolves.toContain(
    'repository\tconcurrency=2',
  );
});

test('a user who runs --help sees that the default CLI is detected from PATH', async () => {
  const output = await run(await tempDir(), await tempDir(), await pathWith([]), '--help');
  const option = output.slice(output.indexOf('--cli pi|claude|codex'));
  const description = option.slice(0, option.indexOf('--hunt-severity'));
  expect(description).toContain('PATH');
  expect(description).not.toContain('else pi');
});
