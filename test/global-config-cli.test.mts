import { execFile } from 'node:child_process';
import { lstat, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { CONFIG_FILE } from '../src/shared/config-fields.mts';
import { COMMANDS, repository, writeConfig } from './helpers.mts';
import { tempDir } from './temp-dir.mts';

const CLI = fileURLToPath(new URL('../src/cli.mts', import.meta.url));

const GLOBAL_PATH = '.config/next-issue/config.json';

const SOURCES = {
  repository: /repository|\.next-issue\//i,
  global: /global|\.config\/next-issue\//i,
  'built-in': /built-?in|default/i,
};

type Source = keyof typeof SOURCES;

async function userHome(fields?: Record<string, unknown>): Promise<string> {
  const home = await tempDir();
  if (fields !== undefined) {
    await mkdir(dirname(join(home, GLOBAL_PATH)), { recursive: true });
    await writeFile(join(home, GLOBAL_PATH), JSON.stringify(fields));
  }
  return home;
}

async function run(home: string, cwd: string, ...argv: string[]): Promise<string> {
  const { stdout } = await promisify(execFile)(process.execPath, [CLI, ...argv], {
    cwd,
    env: { ...process.env, HOME: home },
  });
  return stdout;
}

async function globalFile(home: string): Promise<unknown> {
  return JSON.parse(await readFile(join(home, GLOBAL_PATH), 'utf8'));
}

async function repositoryFile(root: string): Promise<unknown> {
  return JSON.parse(await readFile(join(root, CONFIG_FILE), 'utf8'));
}

async function repositoryWith(fields: Record<string, unknown>): Promise<string> {
  const root = await repository();
  await writeConfig(root, fields);
  return root;
}

function withoutKey(line: string, key: string): string {
  return line.replace(key, '');
}

function settingLine(output: string, key: string): string {
  const token = new RegExp(`(^|[\\s"'\`])${key.replaceAll('.', '\\.')}([\\s"'\`=:]|$)`);
  const lines = output.split('\n').filter((line) => token.test(line));
  expect(lines, `lines for ${key} in:\n${output}`).toHaveLength(1);
  return lines[0]!;
}

function expectSource(text: string, source: Source): void {
  const named = Object.entries(SOURCES)
    .filter(([, pattern]) => pattern.test(text))
    .map(([name]) => name);
  expect(named, `sources named in: ${text}`).toStrictEqual([source]);
}

for (const flag of ['-g', '--global']) {
  test(`a user outside a repository who runs set and get with ${flag} creates the global file and reads the value back`, async () => {
    const home = await userHome();
    const outside = await tempDir();
    expect(await run(home, outside, 'set', flag, 'cli', 'codex')).toBe('');
    expect(await globalFile(home)).toStrictEqual({ cli: 'codex' });
    expect(await run(home, outside, 'get', flag, 'cli')).toBe('codex\n');
  });
}

test('a user who runs get -g with no key sees only the settings stored in the global file', async () => {
  const stored = { cli: 'codex', models: { qa: 'acme/alpha' } };
  const home = await userHome(stored);
  const root = await repositoryWith({ concurrency: 2 });
  expect(JSON.parse(await run(home, root, 'get', '-g'))).toStrictEqual(stored);
});

test('a user who runs get --global for a setting the global file lacks sees neither the repository nor the built-in value', async () => {
  const home = await userHome({ cli: 'codex' });
  const root = await repositoryWith({ concurrency: 2 });
  expect(await run(home, root, 'get', 'cli', '--global')).toBe('codex\n');
  for (const key of ['concurrency', 'maxCiFixes']) {
    await expect(run(home, root, 'get', '--global', key)).rejects.toMatchObject({
      code: 1,
      stdout: '',
    });
  }
});

test('a user who runs get -g with no global file sees an empty object', async () => {
  const output = await run(await userHome(), await tempDir(), 'get', '-g');
  expect(JSON.parse(output)).toStrictEqual({});
});

test('a user who runs get --show-origin with --global sees an error that names both flags', async () => {
  await expect(
    run(await userHome(), await tempDir(), 'get', '--global', '--show-origin'),
  ).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringMatching(/(?=[\s\S]*--global)(?=[\s\S]*--show-origin)/),
  });
});

test('a user whose global file is a symlink and who runs set -g keeps the link and changes its target', async () => {
  const home = await userHome();
  const target = join(await tempDir(), 'config.json');
  await writeFile(target, JSON.stringify({ concurrency: 4 }));
  await mkdir(dirname(join(home, GLOBAL_PATH)), { recursive: true });
  await symlink(target, join(home, GLOBAL_PATH));
  await run(home, await tempDir(), 'set', '-g', 'cli', 'codex');
  expect((await lstat(join(home, GLOBAL_PATH))).isSymbolicLink()).toBe(true);
  expect(JSON.parse(await readFile(target, 'utf8'))).toStrictEqual({
    cli: 'codex',
    concurrency: 4,
  });
});

test('a user whose global file links to a missing file and who runs set -g sees an error and keeps the link', async () => {
  const home = await userHome();
  const target = join(await tempDir(), 'config.json');
  await mkdir(dirname(join(home, GLOBAL_PATH)), { recursive: true });
  await symlink(target, join(home, GLOBAL_PATH));
  await expect(run(home, await tempDir(), 'set', '-g', 'cli', 'codex')).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining(GLOBAL_PATH),
  });
  expect((await lstat(join(home, GLOBAL_PATH))).isSymbolicLink()).toBe(true);
});

test('a user who runs set --global in a repository changes only the global file and keeps its other settings', async () => {
  const home = await userHome({ concurrency: 4, models: { qa: 'acme/alpha' } });
  const root = await repositoryWith({ concurrency: 2 });
  await run(home, root, 'set', '--global', 'models.fixer', 'acme/beta');
  expect(await globalFile(home)).toStrictEqual({
    concurrency: 4,
    models: { fixer: 'acme/beta', qa: 'acme/alpha' },
  });
  expect(await repositoryFile(root)).toStrictEqual({ commands: COMMANDS, concurrency: 2 });
});

for (const key of ['models.reviewer']) {
  const role = key.split('.')[1]!;

  test(`a user who runs set --global ${key} with --append and --remove changes only the global list, without copying the repository model`, async () => {
    const home = await userHome({ cli: 'codex' });
    const fields = { models: { [role]: 'acme/local' } };
    const root = await repositoryWith(fields);
    await run(home, root, 'set', '--global', key, '--append', 'acme/alpha');
    expect(await globalFile(home)).toStrictEqual({
      cli: 'codex',
      models: { [role]: ['acme/alpha'] },
    });
    await run(home, root, 'set', '--global', key, '--append', 'acme/beta');
    expect(await globalFile(home)).toStrictEqual({
      cli: 'codex',
      models: { [role]: ['acme/alpha', 'acme/beta'] },
    });
    await run(home, root, 'set', '--global', key, '--remove', 'acme/alpha');
    await run(home, root, 'set', '--global', key, '--remove', 'acme/beta');
    expect(await globalFile(home)).toStrictEqual({ cli: 'codex' });
    expect(await repositoryFile(root)).toStrictEqual({ commands: COMMANDS, ...fields });
  });
}

for (const flag of ['--append', '--remove']) {
  for (const scope of [[], ['-g']]) {
    test(`a user who runs set ${[...scope, 'models.hunter', flag].join(' ')} sees an error and both files unchanged`, async () => {
      const home = await userHome({ models: { hunter: 'acme/alpha' } });
      const root = await repositoryWith({ models: { hunter: 'acme/alpha' } });
      await expect(
        run(home, root, 'set', ...scope, 'models.hunter', flag, 'acme/alpha'),
      ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('models.hunter') });
      expect(await globalFile(home)).toStrictEqual({ models: { hunter: 'acme/alpha' } });
      expect(await repositoryFile(root)).toStrictEqual({
        commands: COMMANDS,
        models: { hunter: 'acme/alpha' },
      });
    });
  }
}

const HUNTER_LIST = { models: { hunter: ['acme/alpha'] } };

for (const layer of ['repository', 'global'] as const) {
  const scope = layer === 'global' ? ['-g'] : [];

  async function listed(): Promise<{ home: string; root: string }> {
    const home = await userHome(layer === 'global' ? HUNTER_LIST : {});
    const root = await repositoryWith(layer === 'repository' ? HUNTER_LIST : {});
    return { home, root };
  }

  test(`a user whose ${layer} config holds a models.hunter list sees get refuse it and name models.hunter`, async () => {
    const { home, root } = await listed();
    await expect(run(home, root, 'get', 'models.hunter')).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringMatching(/models\.hunter.*one model/),
    });
  });

  for (const change of [['acme/beta'], ['--default']]) {
    test(`a user whose ${layer} config holds a models.hunter list corrects it with set ${[...scope, 'models.hunter', ...change].join(' ')}`, async () => {
      const { home, root } = await listed();
      await run(home, root, 'set', ...scope, 'models.hunter', ...change);
      expect(await run(home, root, 'get', 'models.hunter')).toBe(
        change[0] === '--default' ? 'null\n' : 'acme/beta\n',
      );
    });
  }
}

const REFUSED = [
  { problem: 'an invalid value', key: 'concurrency', change: ['0'] },
  { problem: 'an unknown key', key: 'foo', change: ['1'] },
  { problem: 'a command', key: 'commands.lint', change: ['oxlint'] },
  { problem: 'the remote', key: 'remote', change: ['upstream'] },
  { problem: 'a label', key: 'labels.done', change: ['shipped'] },
  { problem: 'the ignored checks', key: 'ignoredChecks', change: ['--append', 'build'] },
];

for (const { problem, key, change } of REFUSED) {
  test(`a user who runs set -g with ${problem} sees an error that names ${key} and both files unchanged`, async () => {
    const home = await userHome({ cli: 'codex' });
    const root = await repositoryWith({ concurrency: 2 });
    await expect(run(home, root, 'set', '-g', key, ...change)).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(key),
    });
    expect(await globalFile(home)).toStrictEqual({ cli: 'codex' });
    expect(await repositoryFile(root)).toStrictEqual({ commands: COMMANDS, concurrency: 2 });
  });
}

test('a user who runs set -g cli --default removes the global override, so a repository without its own uses the built-in value', async () => {
  const home = await userHome({ cli: 'codex', concurrency: 4 });
  const root = await repositoryWith({});
  await run(home, root, 'set', '-g', 'cli', '--default');
  expect(await globalFile(home)).toStrictEqual({ concurrency: 4 });
  expect(await run(home, root, 'get', 'cli')).toBe('pi\n');
});

const ORIGINS: Array<{ key: string; value: string; source: Source }> = [
  { key: 'cli', value: 'codex', source: 'global' },
  { key: 'concurrency', value: '2', source: 'repository' },
  { key: 'maxCiFixes', value: '5', source: 'built-in' },
  { key: 'models.qa', value: 'acme/alpha', source: 'global' },
  { key: 'models.fixer', value: 'acme/beta', source: 'repository' },
  { key: 'models.hunter', value: 'null', source: 'built-in' },
];

async function layered(): Promise<{ home: string; root: string }> {
  const home = await userHome({
    cli: 'codex',
    concurrency: 4,
    models: { qa: 'acme/alpha', fixer: 'acme/gamma' },
  });
  const root = await repositoryWith({ concurrency: 2, models: { fixer: 'acme/beta' } });
  return { home, root };
}

for (const { key, value, source } of ORIGINS) {
  test(`a user who runs get --show-origin ${key} sees the effective value and that it comes from the ${source} layer`, async () => {
    const { home, root } = await layered();
    const output = await run(home, root, 'get', '--show-origin', key);
    expect(output).toContain(value);
    expectSource(withoutKey(output, key), source);
  });
}

test('a user who runs get --show-origin with no key sees the source of each effective setting and model role', async () => {
  const { home, root } = await layered();
  const output = await run(home, root, 'get', '--show-origin');
  const settings = [
    ...ORIGINS,
    { key: 'commands.lint', value: 'true', source: 'repository' as const },
    { key: 'labels.done', value: 'status:done', source: 'built-in' as const },
    { key: 'models.default', value: 'null', source: 'built-in' as const },
  ];
  for (const { key, value, source } of settings) {
    const line = settingLine(output, key);
    expect(line).toContain(value);
    expectSource(withoutKey(line, key), source);
  }
});

test('a user who runs set and get without -g in a repository changes only the repository file and sees values without origins', async () => {
  const home = await userHome({ cli: 'codex' });
  const root = await repositoryWith({});
  await run(home, root, 'set', '-g', 'concurrency', '4');
  await run(home, root, 'set', 'concurrency', '2');
  expect(await globalFile(home)).toStrictEqual({ cli: 'codex', concurrency: 4 });
  expect(await repositoryFile(root)).toStrictEqual({ commands: COMMANDS, concurrency: 2 });
  expect(await run(home, root, 'get', 'cli')).toBe('codex\n');
  expect(await run(home, root, 'get', 'concurrency')).toBe('2\n');
});

test('a user who runs --help sees both global flags and --show-origin described', async () => {
  const output = await run(await userHome(), await tempDir(), '--help');
  expect(output).toMatch(/(^|[\s[|])-g\b/m);
  expect(output).toContain('--global');
  expect(output).toContain('--show-origin');
});

test('a user whose global file sets labels.skip gets an error that names labels.skip', async () => {
  const home = await userHome({ labels: { skip: 'status:blocked' } });
  const root = await repositoryWith({});
  await expect(run(home, root, 'get')).rejects.toThrow(/labels\.skip/);
});
