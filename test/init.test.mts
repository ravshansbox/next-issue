import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { CONFIG_FILE } from '../src/shared/config-fields.mts';
import { COMMANDS, linkedWorktree, personWorktree, repository, until } from './helpers.mts';
import { tempDir } from './temp-dir.mts';

const CLI = fileURLToPath(new URL('../src/cli.mts', import.meta.url));
const SKILLS = fileURLToPath(new URL('../skills/', import.meta.url));
const OWNERSHIP_MARKER = '.next-issue-skill';
const TERMINAL_STDIN = '--import=data:text/javascript,process.stdin.isTTY=true';
const FULL_DISK = `--import=data:text/javascript,${encodeURIComponent(
  "import fs from 'node:fs/promises';import { syncBuiltinESMExports } from 'node:module';fs.cp = async (source, destination) => { await fs.mkdir(destination, { recursive: true }); await fs.writeFile(destination + '/SKILL.md', 'half'); throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); };syncBuiltinESMExports();",
)}`;

const ANSWERED = {
  setup: 'cargo fetch --locked',
  format: 'cargo fmt --check',
  typecheck: 'cargo check',
  lint: 'cargo clippy -- -D warnings',
  testChanged: 'cargo test',
};

const ANSWERS = `${Object.values(ANSWERED).join('\n')}\n\n`;

function inTerminal(cwd: string, home: string, args: string[], input: string, imports: string[]) {
  const child = promisify(execFile)(
    process.execPath,
    [TERMINAL_STDIN, ...imports, CLI, 'init', ...args],
    { cwd, env: { ...process.env, HOME: home } },
  );
  child.child.stdin?.end(input);
  return child;
}

function init(cwd: string, home: string, args: string[], input = ANSWERS) {
  return inTerminal(cwd, home, args, input, []);
}

function initOnFullDisk(cwd: string, home: string, args: string[]) {
  return inTerminal(cwd, home, args, ANSWERS, [FULL_DISK]);
}

function initWithoutTerminal(cwd: string, home: string, args: string[]) {
  return promisify(execFile)(process.execPath, [CLI, 'init', ...args], {
    cwd,
    env: { ...process.env, HOME: home },
  });
}

async function assertInstalled(folder: string): Promise<void> {
  for (const file of [
    'create-issue/SKILL.md',
    'create-issue/template.md',
    'answer-hand-over/SKILL.md',
    'set-up-repository/SKILL.md',
  ]) {
    expect(await readFile(join(folder, file), 'utf8'), file).toBe(
      await readFile(join(SKILLS, file), 'utf8'),
    );
  }
}

async function untouched(root: string, home: string): Promise<void> {
  expect(await readdir(home)).toStrictEqual([]);
  expect((await readdir(root)).sort()).toStrictEqual(['.claude', '.git', '.next-issue']);
  expect(JSON.parse(await readFile(join(root, CONFIG_FILE), 'utf8'))).toStrictEqual({
    commands: COMMANDS,
  });
  expect(await readFile(join(root, '.git/info/exclude'), 'utf8')).not.toMatch(/\.next-issue\//);
}

function pauseAt(barrier: string): string {
  return `
  await realWriteFile(${JSON.stringify(join(barrier, 'held'))}, '');
  while (!existsSync(${JSON.stringify(join(barrier, 'released'))})) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }`;
}

function preload(body: string): string {
  return `--import=data:text/javascript,${encodeURIComponent(`
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const realWriteFile = fs.writeFile;
const realRename = fs.rename;
${body}
syncBuiltinESMExports();
`)}`;
}

function holdConfigWrite(barrier: string): string {
  return preload(`
fs.writeFile = async (path, data, ...rest) => {
  if (!String(path).includes('/.next-issue/config.json')) {
    return realWriteFile(path, data, ...rest);
  }
  await realWriteFile(path, String(data).slice(0, 10), ...rest);${pauseAt(barrier)}
  return realWriteFile(path, data, ...rest);
};`);
}

function holdOldConfigMove(barrier: string): string {
  return preload(`
fs.rename = async (from, to) => {
  if (String(from).endsWith('/next-issue.config.json')) {${pauseAt(barrier)}
  }
  return realRename(from, to);
};`);
}

async function whileInitIsHeld<T>(
  root: string,
  home: string,
  hold: (barrier: string) => string,
  during: () => Promise<T>,
): Promise<T> {
  const barrier = await tempDir();
  const running = inTerminal(root, home, [], ANSWERS, [hold(barrier)]);
  const held = join(barrier, 'held');
  try {
    await until(
      () => existsSync(held) || running.child.exitCode !== null,
      'init to pause on the config file',
    );
    expect(existsSync(held), 'init paused on the config file').toBe(true);
    return await during();
  } finally {
    await writeFile(join(barrier, 'released'), '');
    await running;
  }
}

function readDuringConfigWrite(root: string, home: string): Promise<string> {
  return whileInitIsHeld(root, home, holdConfigWrite, () =>
    readFile(join(root, CONFIG_FILE), 'utf8'),
  );
}

test(
  'two users who run init at the same time in a repository with an old config file both get exit code 0, and the moved file keeps its settings',
  { timeout: 30_000 },
  async () => {
    const home = await tempDir();
    const root = await repository();
    await rm(join(root, CONFIG_FILE));
    await writeFile(join(root, 'next-issue.config.json'), '{ "maxCiFixes": 9 }\n');
    await whileInitIsHeld(root, home, holdOldConfigMove, () => init(root, home, []));
    expect(JSON.parse(await readFile(join(root, CONFIG_FILE), 'utf8'))).toStrictEqual({
      commands: ANSWERED,
      maxCiFixes: 9,
    });
  },
);

test(
  'a user who reads the config file while init replaces it gets the complete old content, and init leaves no draft behind',
  { timeout: 30_000 },
  async () => {
    const home = await tempDir();
    const root = await repository();
    const old = await readFile(join(root, CONFIG_FILE), 'utf8');
    expect(await readDuringConfigWrite(root, home)).toBe(old);
    expect(await writtenCommands(root)).toStrictEqual(ANSWERED);
    expect(await readdir(join(root, '.next-issue'))).toStrictEqual(['config.json']);
  },
);

test(
  'a user who reads the config file while init saves the commands in a moved old config gets complete JSON, and init leaves no draft behind',
  { timeout: 30_000 },
  async () => {
    const home = await tempDir();
    const root = await repository();
    await rm(join(root, CONFIG_FILE));
    await writeFile(join(root, 'next-issue.config.json'), '{ "maxCiFixes": 9 }\n');
    expect(JSON.parse(await readDuringConfigWrite(root, home))).toStrictEqual({ maxCiFixes: 9 });
    expect(await writtenCommands(root)).toStrictEqual(ANSWERED);
    expect(await readdir(join(root, '.next-issue'))).toStrictEqual(['config.json']);
  },
);

test('a user who runs init gets the config file, the exclude lines and the skills in .claude/skills and .agents/skills of the main worktree, with output that names each and nothing in their home', async () => {
  const home = await tempDir();
  const root = await repository();
  const { stdout } = await init(root, home, []);
  expect(await readdir(home)).toStrictEqual([]);
  expect(stdout).toMatch(/wrote .*\.next-issue\/config\.json\n/);
  expect(stdout).toMatch(/added \.next-issue\/ to .*info\/exclude/);
  for (const name of ['create-issue', 'answer-hand-over', 'set-up-repository']) {
    expect(stdout).toMatch(new RegExp(`added \\.agents/skills/${name}/ to .*info/exclude`));
  }
  for (const folder of [join(root, '.claude', 'skills'), join(root, '.agents', 'skills')]) {
    await assertInstalled(folder);
    expect(stdout).toMatch(new RegExp(`wrote ${join(folder, 'create-issue')}\n`));
    expect(stdout).toMatch(new RegExp(`wrote ${join(folder, 'answer-hand-over')}\n`));
    expect(stdout).toMatch(new RegExp(`wrote ${join(folder, 'set-up-repository')}\n`));
  }
});

test('a user with a global file who runs init gets a config file with only the commands', async () => {
  const home = await tempDir();
  await mkdir(join(home, '.config', 'next-issue'), { recursive: true });
  await writeFile(join(home, '.config', 'next-issue', 'config.json'), '{ "cli": "codex" }\n');
  const root = await repository();
  await init(root, home, []);
  expect(JSON.parse(await readFile(join(root, CONFIG_FILE), 'utf8'))).toStrictEqual({
    commands: ANSWERED,
  });
});

test('a user with a malformed global file who runs init gets the config file and the skills', async () => {
  const home = await tempDir();
  const root = await repository();
  await mkdir(join(home, '.config/next-issue'), { recursive: true });
  await writeFile(join(home, '.config/next-issue/config.json'), '{ oops');
  await init(root, home, []);
  expect(JSON.parse(await readFile(join(root, CONFIG_FILE), 'utf8'))).toStrictEqual({
    commands: ANSWERED,
  });
  await assertInstalled(join(root, '.claude/skills'));
});

test('a user who runs init in a terminal is asked for setup, format, typecheck, lint and testChanged in that order and gets the answers in commands of the config file', async () => {
  const home = await tempDir();
  const root = await repository();
  const { stdout } = await init(root, home, []);
  const asked = ['setup', 'format', 'typecheck', 'lint', 'testChanged'].map((name) =>
    stdout.indexOf(`(${name})`),
  );
  expect(asked[0]! >= 0, stdout).toBeTruthy();
  expect(asked).toStrictEqual([...asked].sort((left, right) => left - right));
  expect(JSON.parse(await readFile(join(root, CONFIG_FILE), 'utf8')).commands).toStrictEqual(
    ANSWERED,
  );
});

function assertNamesMissing(stdout: string, missing: string[]): void {
  const report = stdout
    .slice(stdout.indexOf('(testChanged)'))
    .split('\n')
    .find((line) => /\bstart\b.*\bneeds?\b|\bneeds?\b.*\bstart\b/.test(line));
  expect(report, stdout).toBeDefined();
  for (const name of ['setup', 'format', 'typecheck', 'lint', 'testChanged']) {
    const named = new RegExp(`\\b${name}\\b`).test(report!);
    expect(named, `${name} in ${report}`).toBe(missing.includes(name));
  }
}

function question(stdout: string, name: string): string {
  return stdout.split(/(?<=: )/).find((part) => part.includes(`(${name})`)) ?? '';
}

const LEAVES_FOR_LATER = /empty answer.*\blater\b/i;

test('a user who gives an empty answer to the typecheck and lint questions of init gets exit code 0, a config file with only the other answers, the skills and output that names typecheck and lint as needed by start', async () => {
  const home = await tempDir();
  const root = await repository();
  const { stdout } = await init(root, home, [], 'true\ncargo fmt --check\n\n\ncargo test\n\n');
  const config = JSON.parse(await readFile(join(root, CONFIG_FILE), 'utf8'));
  expect(config).toStrictEqual({
    commands: { setup: 'true', format: 'cargo fmt --check', testChanged: 'cargo test' },
  });
  await assertInstalled(join(root, '.claude', 'skills'));
  await assertInstalled(join(root, '.agents', 'skills'));
  assertNamesMissing(stdout, ['typecheck', 'lint']);
});

test('a user who gives an empty answer to every command question of init gets exit code 0, a config file with no commands, the skills and output that names each of the five commands', async () => {
  const home = await tempDir();
  const root = await repository();
  const { stdout } = await init(root, home, [], '\n\n\n\n\n\n');
  expect(await writtenCommands(root)).toStrictEqual({});
  await assertInstalled(join(root, '.claude', 'skills'));
  assertNamesMissing(stdout, ['setup', 'format', 'typecheck', 'lint', 'testChanged']);
});

function skillAdvice(stdout: string): string | undefined {
  return stdout
    .split('\n')
    .find(
      (line) =>
        /\brun\b/i.test(line) &&
        /\bset-up-repository\b.*\bskill\b|\bskill\b.*\bset-up-repository\b/.test(line),
    );
}

test('a user who leaves a required command out of init is told to run the set-up-repository skill in their agent', async () => {
  const home = await tempDir();
  const root = await repository();
  const { stdout } = await init(
    root,
    home,
    [],
    'true\ncargo fmt --check\n\ncargo clippy\ncargo test\n\n',
  );
  expect(skillAdvice(stdout), stdout).toMatch(/\bagent\b/);
});

test('a user who answers every required command of init is not told to run the set-up-repository skill', async () => {
  const home = await tempDir();
  const root = await repository();
  const { stdout } = await init(root, home, []);
  expect(skillAdvice(stdout), stdout).toBeUndefined();
});

test('a user with no command suggestion who runs init reads at each required question that an empty answer leaves the command for later', async () => {
  const home = await tempDir();
  const root = await repository();
  const { stdout } = await init(root, home, []);
  for (const name of ['setup', 'format', 'typecheck', 'lint', 'testChanged']) {
    expect(question(stdout, name), name).toMatch(LEAVES_FOR_LATER);
  }
});

test('a user who runs init again after leaving a command out gets the outdated next-issue skill copies updated', async () => {
  const home = await tempDir();
  const root = await repository();
  const input = 'true\ncargo fmt --check\n\ncargo clippy\ncargo test\n\n';
  await init(root, home, [], input);
  const folders = [join(root, '.claude', 'skills'), join(root, '.agents', 'skills')];
  for (const folder of folders) {
    await writeFile(join(folder, 'create-issue', 'SKILL.md'), 'outdated');
    await writeFile(join(folder, 'set-up-repository', 'SKILL.md'), 'outdated');
  }
  await init(root, home, [], input);
  for (const folder of folders) {
    await assertInstalled(folder);
  }
});

test('a user with a root next-issue.config.json who leaves a command out of init gets the file moved with only the answered commands and exit code 0', async () => {
  const home = await tempDir();
  const root = await repository();
  await rm(join(root, CONFIG_FILE));
  await writeFile(join(root, 'next-issue.config.json'), '{ "maxCiFixes": 9 }\n');
  const { stdout } = await init(
    root,
    home,
    [],
    'true\ncargo fmt --check\n\ncargo clippy\ncargo test\n\n',
  );
  expect(JSON.parse(await readFile(join(root, CONFIG_FILE), 'utf8'))).toStrictEqual({
    maxCiFixes: 9,
    commands: {
      setup: 'true',
      format: 'cargo fmt --check',
      lint: 'cargo clippy',
      testChanged: 'cargo test',
    },
  });
  await assertInstalled(join(root, '.claude', 'skills'));
  assertNamesMissing(stdout, ['typecheck']);
});

test('a user who runs init with no terminal gets exit code 1, an error that says init needs a terminal to ask for the commands and nothing written', async () => {
  const home = await tempDir();
  const root = await repository();
  await linkedWorktree(root);
  await expect(initWithoutTerminal(root, home, [])).rejects.toThrow(
    expect.toSatisfy((error: { code: number; stderr: string }) => {
      expect(error.code).toBe(1);
      expect(error.stderr).toMatch(/`init` needs a terminal to ask for the commands/);
      return true;
    }),
  );
  await untouched(root, home);
});

test('a user whose config file is not valid JSON runs init and gets only the commands in it, the skills and exit code 0', async () => {
  const home = await tempDir();
  const root = await repository();
  await writeFile(join(root, '.next-issue/config.json'), '{ "maxCiFixes": ');
  const { stdout } = await init(root, home, []);
  expect(JSON.parse(await readFile(join(root, '.next-issue/config.json'), 'utf8'))).toStrictEqual({
    commands: ANSWERED,
  });
  expect(stdout).toMatch(new RegExp(`wrote ${join(root, '.next-issue/config.json')}\n`));
  await assertInstalled(join(root, '.claude', 'skills'));
});

test('a user who runs init in a linked worktree gets the skills in .claude/skills and .agents/skills of the main worktree', async () => {
  const home = await tempDir();
  const root = await repository();
  const linked = await linkedWorktree(root);
  await init(linked, home, []);
  await assertInstalled(join(root, '.claude', 'skills'));
  await assertInstalled(join(root, '.agents', 'skills'));
  expect(await readdir(home)).toStrictEqual([]);
});

test('a user who runs init with a config file there already gets only the commands in it, sees wrote with its path, gets the skills and the exclude lines, and exit code 0', async () => {
  const home = await tempDir();
  const root = await repository();
  await writeFile(join(root, '.next-issue/config.json'), '{ "maxCiFixes": 9 }\n');
  const { stdout } = await init(root, home, []);
  expect(JSON.parse(await readFile(join(root, '.next-issue/config.json'), 'utf8'))).toStrictEqual({
    commands: ANSWERED,
  });
  expect(stdout).toMatch(new RegExp(`wrote ${join(root, '.next-issue/config.json')}\n`));
  expect(stdout).toMatch(/added \.next-issue\/ to .*info\/exclude/);
  await assertInstalled(join(root, '.claude', 'skills'));
});

test('a user who runs init over unmodified shipped copies from before the ownership marker gets them replaced and keeps their other skills', async () => {
  const home = await tempDir();
  const root = await repository();
  const folder = join(root, '.claude', 'skills');
  for (const name of ['create-issue', 'answer-hand-over']) {
    const target = join(folder, name);
    await cp(join(SKILLS, name), target, { recursive: true });
    await rm(join(target, OWNERSHIP_MARKER), { force: true });
  }
  await mkdir(join(folder, 'mine'));
  await writeFile(join(folder, 'mine', 'SKILL.md'), 'mine');
  const { stdout } = await init(root, home, []);
  await assertInstalled(folder);
  expect((await readdir(join(folder, 'create-issue'))).sort()).toStrictEqual([
    OWNERSHIP_MARKER,
    'SKILL.md',
    'template.md',
  ]);
  expect((await readdir(join(folder, 'answer-hand-over'))).sort()).toStrictEqual([
    OWNERSHIP_MARKER,
    'SKILL.md',
  ]);
  expect(stdout).toMatch(new RegExp(`^wrote ${join(folder, 'create-issue')}$`, 'm'));
  expect(stdout).toMatch(new RegExp(`^wrote ${join(folder, 'answer-hand-over')}$`, 'm'));
  expect(await readFile(join(folder, 'mine', 'SKILL.md'), 'utf8')).toBe('mine');
  expect((await readdir(folder)).sort()).toStrictEqual([
    'answer-hand-over',
    'create-issue',
    'mine',
    'set-up-repository',
  ]);
});

test('a user with custom create-issue and answer-hand-over skills whose descriptions mention next-issue who runs init keeps both folders unchanged in both folders of the user and project scopes, sees kept for each and exit code 0', async () => {
  for (const scope of ['user', 'project']) {
    const home = await tempDir();
    const root = await repository();
    const base = scope === 'user' ? home : root;
    const skills = new Map<string, string>();
    for (const parent of ['.claude', '.agents']) {
      for (const name of ['create-issue', 'answer-hand-over', 'set-up-repository']) {
        const folder = join(base, parent, 'skills', name);
        const skill = `---\nname: ${name}\ndescription: A custom ${name} skill that works with next-issue.\n---\n\nmine\n`;
        await mkdir(folder, { recursive: true });
        await writeFile(join(folder, 'SKILL.md'), skill);
        await writeFile(join(folder, 'notes.md'), 'mine');
        skills.set(folder, skill);
      }
    }
    const { stdout } = await init(root, home, []);
    for (const [folder, skill] of skills) {
      expect((await readdir(folder)).sort()).toStrictEqual(['SKILL.md', 'notes.md']);
      expect(await readFile(join(folder, 'SKILL.md'), 'utf8')).toBe(skill);
      expect(await readFile(join(folder, 'notes.md'), 'utf8')).toBe('mine');
      const reason =
        scope === 'user' ? 'edited or not a known next-issue copy' : 'not a next-issue skill';
      expect(stdout).toMatch(new RegExp(`^kept ${folder}: ${reason}$`, 'm'));
      expect(stdout).not.toMatch(new RegExp(`wrote ${folder}`));
    }
  }
});

test('a user with next-issue copies of the skills in ~/.claude/skills and ~/.agents/skills, one from before the ownership marker, who runs init gets each copy removed, sees removed with its folder and keeps their other skills', async () => {
  const home = await tempDir();
  const root = await repository();
  const removed: string[] = [];
  for (const parent of ['.claude', '.agents']) {
    for (const name of ['create-issue', 'answer-hand-over', 'set-up-repository']) {
      const folder = join(home, parent, 'skills', name);
      await cp(join(SKILLS, name), folder, { recursive: true });
      removed.push(folder);
    }
  }
  await rm(join(home, '.agents', 'skills', 'create-issue', OWNERSHIP_MARKER));
  await mkdir(join(home, '.claude', 'skills', 'mine'));
  await writeFile(join(home, '.claude', 'skills', 'mine', 'SKILL.md'), 'mine');
  const { stdout } = await init(root, home, []);
  for (const folder of removed) {
    expect(stdout).toMatch(new RegExp(`^removed ${folder}$`, 'm'));
  }
  expect(await readdir(join(home, '.claude', 'skills'))).toStrictEqual(['mine']);
  expect(await readdir(join(home, '.agents', 'skills'))).toStrictEqual([]);
  await assertInstalled(join(root, '.claude', 'skills'));
  await assertInstalled(join(root, '.agents', 'skills'));
});

test('a user who runs init keeps their customised user-wide skill', async () => {
  const home = await tempDir();
  const root = await repository();
  const folder = join(home, '.claude', 'skills', 'create-issue');
  await cp(join(SKILLS, 'create-issue'), folder, { recursive: true });
  const skill = join(folder, 'SKILL.md');
  const customised = `${await readFile(skill, 'utf8')}\nFollow our team's issue checklist.\n`;
  await writeFile(skill, customised);

  await init(root, home, []);
  expect(await readFile(skill, 'utf8')).toBe(customised);
});

test('a user who runs init when the skill copy fails part way keeps the skill installed before, has no half-written copy left and gets an error and exit code 1', async () => {
  const home = await tempDir();
  const root = await repository();
  const folder = join(root, '.claude', 'skills');
  const createIssue = join(folder, 'create-issue');
  await cp(join(SKILLS, 'create-issue'), createIssue, { recursive: true });
  await rm(join(createIssue, OWNERSHIP_MARKER), { force: true });
  await expect(initOnFullDisk(root, home, [])).rejects.toThrow(
    expect.toSatisfy((error: { code: number; stderr: string }) => {
      expect(error.code).toBe(1);
      expect(error.stderr).toMatch(/^ENOSPC/m);
      return true;
    }),
  );
  expect(await readdir(folder)).toStrictEqual(['create-issue']);
  expect((await readdir(createIssue)).sort()).toStrictEqual(['SKILL.md', 'template.md']);
  expect(await readFile(join(createIssue, 'SKILL.md'), 'utf8')).toBe(
    await readFile(join(SKILLS, 'create-issue', 'SKILL.md'), 'utf8'),
  );
});

test('a user who runs init in a terminal and closes stdin at the first command question gets an error that says no answer came, exit code 1 and nothing written', async () => {
  const home = await tempDir();
  const root = await repository();
  await linkedWorktree(root);
  await expect(init(root, home, [], '')).rejects.toThrow(
    expect.toSatisfy((error: { code: number; stderr: string }) => {
      expect(error.code).toBe(1);
      expect(error.stderr).toMatch(/stdin closed before an answer/);
      return true;
    }),
  );
  await untouched(root, home);
});

test('a user who runs init with their own worktree .worktrees/42 keeps it on branch 42 with its edited, untracked and ignored files, and sees no worktree named as removed', async () => {
  const home = await tempDir();
  const root = await repository();
  const { path, assertKept } = await personWorktree(root);
  const { stdout } = await init(root, home, []);
  await assertKept();
  expect(!stdout.includes(path)).toBeTruthy();
});

async function packageRepository(fields: object, lockfiles: string[] = []): Promise<string> {
  const root = await repository();
  await writeFile(join(root, 'package.json'), JSON.stringify(fields));
  for (const lockfile of lockfiles) {
    await writeFile(join(root, lockfile), '');
  }
  return root;
}

const ALL_SCRIPTS = { format: 'x', typecheck: 'x', lint: 'x', 'test:changed': 'x' };

async function writtenCommands(root: string): Promise<unknown> {
  return JSON.parse(await readFile(join(root, CONFIG_FILE), 'utf8')).commands;
}

function assertAsksTestChangedWithoutPrefill(stdout: string): void {
  expect(stdout).not.toMatch(/\(test\)/);
  const asked = question(stdout, 'testChanged');
  expect(asked).toMatch(/\(testChanged\)/);
  expect(asked).not.toContain('[');
  expect(asked).not.toMatch(/optional/i);
  expect(asked).toMatch(LEAVES_FOR_LATER);
}

async function assertFailsUnwritten(
  root: string,
  home: string,
  input: string,
  error: RegExp,
): Promise<void> {
  await expect(init(root, home, [], input)).rejects.toThrow(
    expect.toSatisfy((failure: { code: number; stderr: string }) => {
      expect(failure.code).toBe(1);
      expect(failure.stderr).toMatch(error);
      return true;
    }),
  );
  expect(await writtenCommands(root)).toStrictEqual(COMMANDS);
  expect(await readdir(home)).toStrictEqual([]);
}

test('a user whose package.json names pnpm in packageManager and has the four scripts, with test:changed, runs init, accepts every prefill with Enter and gets the pnpm commands in the config file', async () => {
  const home = await tempDir();
  const root = await packageRepository({ packageManager: 'pnpm@9.1.0', scripts: ALL_SCRIPTS }, [
    'package-lock.json',
  ]);
  const { stdout } = await init(root, home, [], '\n\n\n\n\n\n\n');
  expect(stdout).toMatch(/\(npm\/pnpm\/yarn\/bun\) \[pnpm\]/);
  expect(stdout).toMatch(/\(format\) \[pnpm run format\]/);
  expect(stdout).toMatch(/\(lint\) \[pnpm run lint\]/);
  expect(await writtenCommands(root)).toStrictEqual({
    setup: 'pnpm install',
    format: 'pnpm run format',
    typecheck: 'pnpm run typecheck',
    lint: 'pnpm run lint',
    testChanged: 'pnpm run test:changed',
  });
});

test('a user with a single lockfile and no packageManager field runs init and sees the package manager of that lockfile as the prefill, which an empty answer picks', async () => {
  for (const [lockfile, manager] of [
    ['yarn.lock', 'yarn'],
    ['bun.lock', 'bun'],
    ['bun.lockb', 'bun'],
    ['pnpm-lock.yaml', 'pnpm'],
    ['package-lock.json', 'npm'],
  ] as const) {
    const home = await tempDir();
    const root = await packageRepository({ scripts: ALL_SCRIPTS }, [lockfile]);
    const { stdout } = await init(root, home, [], '\n\n\n\n\n\n\n');
    expect(stdout).toMatch(new RegExp(`\\(npm/pnpm/yarn/bun\\) \\[${manager}\\]`));
    expect(await writtenCommands(root)).toStrictEqual({
      setup: `${manager} install`,
      format: `${manager} run format`,
      typecheck: `${manager} run typecheck`,
      lint: `${manager} run lint`,
      testChanged: `${manager} run test:changed`,
    });
  }
});

test('a user with a package.json, no lockfile and no packageManager field runs init and sees npm as the package manager prefill', async () => {
  const home = await tempDir();
  const root = await packageRepository({ scripts: ALL_SCRIPTS });
  const { stdout } = await init(root, home, [], '\n\n\n\n\n\n\n');
  expect(stdout).toMatch(/\(npm\/pnpm\/yarn\/bun\) \[npm\]/);
  expect(((await writtenCommands(root)) as { setup: string }).setup).toBe('npm install');
});

test('a user with package-lock.json and yarn.lock and no packageManager field runs init, sees both lockfiles named, gets no prefill and on an empty answer exit code 1 and nothing written', async () => {
  const home = await tempDir();
  const root = await packageRepository({ scripts: ALL_SCRIPTS }, [
    'package-lock.json',
    'yarn.lock',
  ]);
  await expect(init(root, home, [], '\n\n\n\n\n\n\n')).rejects.toThrow(
    expect.toSatisfy((failure: { code: number; stdout: string; stderr: string }) => {
      expect(failure.code).toBe(1);
      expect(failure.stdout).toMatch(/several lockfiles: package-lock\.json, yarn\.lock/);
      expect(failure.stdout).not.toMatch(/\(npm\/pnpm\/yarn\/bun\) \[/);
      expect(failure.stderr).toMatch(/answer npm, pnpm, yarn or bun/);
      return true;
    }),
  );
  expect(await writtenCommands(root)).toStrictEqual(COMMANDS);
  expect(await readdir(home)).toStrictEqual([]);
});

test('a user who answers the package manager question with another name than npm, pnpm, yarn or bun gets exit code 1 and nothing written', async () => {
  const home = await tempDir();
  const root = await packageRepository({ scripts: ALL_SCRIPTS });
  await assertFailsUnwritten(root, home, 'deno\n\n\n\n\n\n', /answer npm, pnpm, yarn or bun/);
});

test('a user whose package.json has no typecheck script runs init, reads that an empty answer leaves typecheck for later and gets the other prefills without typecheck in commands', async () => {
  const home = await tempDir();
  const root = await packageRepository({
    scripts: { format: 'x', lint: 'x', 'test:changed': 'x' },
  });
  const { stdout } = await init(root, home, [], '\n\n\n\n\n\n\n');
  expect(question(stdout, 'typecheck')).toMatch(LEAVES_FOR_LATER);
  expect(stdout).toMatch(/\(format\) \[npm run format\]/);
  expect(stdout).toMatch(/\(lint\) \[npm run lint\]/);
  for (const name of ['setup', 'format', 'lint', 'testChanged']) {
    expect(question(stdout, name), name).not.toMatch(LEAVES_FOR_LATER);
  }
  expect(await writtenCommands(root)).toStrictEqual({
    setup: 'npm install',
    format: 'npm run format',
    lint: 'npm run lint',
    testChanged: 'npm run test:changed',
  });
  assertNamesMissing(stdout, ['typecheck']);
});

test('a user who types an answer to a prefilled command question in init gets the typed answer in commands instead of the prefill', async () => {
  const home = await tempDir();
  const root = await packageRepository({
    packageManager: 'yarn@4.0.0',
    scripts: ALL_SCRIPTS,
  });
  await init(
    root,
    home,
    [],
    '\nyarn install --immutable\nyarn prettier --write .\n\n\nyarn vitest\n\n',
  );
  expect(await writtenCommands(root)).toStrictEqual({
    setup: 'yarn install --immutable',
    format: 'yarn prettier --write .',
    typecheck: 'yarn run typecheck',
    lint: 'yarn run lint',
    testChanged: 'yarn vitest',
  });
});

test('a user whose package.json has a test script but no test:changed script runs init, accepts every prefill with Enter and is asked for testChanged as a required command with no prefill, not for test', async () => {
  const home = await tempDir();
  const root = await packageRepository({
    scripts: {
      format: 'x',
      typecheck: 'x',
      lint: 'x',
      test: 'x',
      'test-changed': 'x',
      testChanged: 'x',
    },
  });
  const { stdout } = await init(root, home, [], '\n\n\n\n\n\n\n');
  assertAsksTestChangedWithoutPrefill(stdout);
  expect(await writtenCommands(root)).toStrictEqual({
    setup: 'npm install',
    format: 'npm run format',
    typecheck: 'npm run typecheck',
    lint: 'npm run lint',
  });
  assertNamesMissing(stdout, ['testChanged']);
});

test('a user with no root package.json runs init and is asked no package manager question and no test question, only a required testChanged question with no prefill', async () => {
  const home = await tempDir();
  const root = await repository();
  const { stdout } = await init(root, home, []);
  expect(stdout).not.toMatch(/npm\/pnpm\/yarn\/bun/);
  assertAsksTestChangedWithoutPrefill(stdout);
  expect(await writtenCommands(root)).toStrictEqual(ANSWERED);
});

test('a user whose package.json has a test:changed script runs init, accepts every prefill with Enter and gets that script as testChanged and no test command', async () => {
  const home = await tempDir();
  const root = await packageRepository({
    packageManager: 'pnpm@9.1.0',
    scripts: { ...ALL_SCRIPTS, test: 'vitest run', 'test:changed': 'vitest run --changed' },
  });
  const { stdout } = await init(root, home, [], '\n\n\n\n\n\n\n');
  expect(stdout).toMatch(/\(testChanged\) \[pnpm run test:changed\]/);
  expect(stdout).not.toMatch(/\(test\)/);
  expect(await writtenCommands(root)).toStrictEqual({
    setup: 'pnpm install',
    format: 'pnpm run format',
    typecheck: 'pnpm run typecheck',
    lint: 'pnpm run lint',
    testChanged: 'pnpm run test:changed',
  });
});
