import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { CONFIG_FILE } from '../src/shared/config-fields.mts';
import { COMMANDS, linkedWorktree, personWorktree, repository } from './helpers.mts';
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
  test: 'cargo test',
};

const ANSWERS = `${Object.values(ANSWERED).join('\n')}\n`;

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

function initInTerminal(cwd: string, home: string, answer: string) {
  return inTerminal(cwd, home, [], answer === '' ? '' : `${answer}${ANSWERS}`, []);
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
  ]) {
    assert.equal(
      await readFile(join(folder, file), 'utf8'),
      await readFile(join(SKILLS, file), 'utf8'),
      file,
    );
  }
}

async function untouched(root: string, home: string): Promise<void> {
  assert.deepEqual(await readdir(home), []);
  assert.deepEqual((await readdir(root)).sort(), ['.claude', '.git', '.next-issue']);
  assert.deepEqual(JSON.parse(await readFile(join(root, CONFIG_FILE), 'utf8')), {
    commands: COMMANDS,
  });
  assert.doesNotMatch(await readFile(join(root, '.git/info/exclude'), 'utf8'), /\.next-issue\//);
}

test('a user who runs init --scope user gets the config file, the exclude lines and the skills in ~/.claude/skills and ~/.agents/skills, with output that names each', async () => {
  const home = await tempDir();
  const root = await repository();
  const { stdout } = await init(root, home, ['--scope', 'user']);
  assert.match(stdout, /wrote .*\.next-issue\/config\.json\n/);
  assert.match(stdout, /added \.next-issue\/ to .*info\/exclude/);
  for (const name of ['create-issue', 'answer-hand-over']) {
    assert.match(stdout, new RegExp(`added \\.agents/skills/${name}/ to .*info/exclude`));
  }
  for (const folder of [join(home, '.claude', 'skills'), join(home, '.agents', 'skills')]) {
    await assertInstalled(folder);
    assert.match(stdout, new RegExp(`wrote ${join(folder, 'create-issue')}\n`));
    assert.match(stdout, new RegExp(`wrote ${join(folder, 'answer-hand-over')}\n`));
  }
});

test('a user who runs init in a terminal is asked for setup, format, typecheck, lint and test in that order and gets the answers in commands of the config file', async () => {
  const home = await tempDir();
  const root = await repository();
  const { stdout } = await init(root, home, ['--scope', 'user']);
  const asked = ['setup', 'format', 'typecheck', 'lint', 'test'].map((name) =>
    stdout.indexOf(`(${name})`),
  );
  assert.ok(asked[0]! >= 0, stdout);
  assert.deepEqual(
    asked,
    [...asked].sort((left, right) => left - right),
  );
  assert.deepEqual(JSON.parse(await readFile(join(root, CONFIG_FILE), 'utf8')).commands, ANSWERED);
});

test('a user who gives an empty answer to a command question in init gets exit code 1, an error that names the command and the config file and info/exclude unchanged', async () => {
  const home = await tempDir();
  const root = await repository();
  await linkedWorktree(root);
  await assert.rejects(
    init(root, home, ['--scope', 'user'], 'true\ncargo fmt --check\n\ncargo clippy\ncargo test\n'),
    (error: { code: number; stderr: string }) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /typecheck/);
      return true;
    },
  );
  await untouched(root, home);
});

test('a user who runs init with no terminal gets exit code 1, an error that says init needs a terminal to ask for the commands and nothing written', async () => {
  const home = await tempDir();
  const root = await repository();
  await linkedWorktree(root);
  for (const args of [['--scope', 'user'], []]) {
    await assert.rejects(
      initWithoutTerminal(root, home, args),
      (error: { code: number; stderr: string }) => {
        assert.equal(error.code, 1);
        assert.match(error.stderr, /`init` needs a terminal to ask for the commands/);
        return true;
      },
    );
  }
  await untouched(root, home);
});

test('a user whose config file is not valid JSON runs init and gets the defaults in it, the skills and exit code 0', async () => {
  const home = await tempDir();
  const root = await repository();
  await writeFile(join(root, '.next-issue/config.json'), '{ "maxCiFixes": ');
  const { stdout } = await init(root, home, ['--scope', 'user']);
  assert.equal(
    JSON.parse(await readFile(join(root, '.next-issue/config.json'), 'utf8')).maxCiFixes,
    5,
  );
  assert.match(stdout, new RegExp(`wrote ${join(root, '.next-issue/config.json')}\n`));
  await assertInstalled(join(home, '.claude', 'skills'));
});

test('a user who runs init --scope project in a linked worktree gets the skills in .claude/skills and .agents/skills of the main worktree', async () => {
  const home = await tempDir();
  const root = await repository();
  const linked = await linkedWorktree(root);
  await init(linked, home, ['--scope', 'project']);
  await assertInstalled(join(root, '.claude', 'skills'));
  await assertInstalled(join(root, '.agents', 'skills'));
  assert.deepEqual(await readdir(home), []);
});

test('a user who runs init with a config file there already gets the defaults in it, sees wrote with its path and never kept, gets the skills and the exclude lines, and exit code 0', async () => {
  const home = await tempDir();
  const root = await repository();
  await writeFile(join(root, '.next-issue/config.json'), '{ "maxCiFixes": 9 }\n');
  const { stdout } = await init(root, home, ['--scope', 'user']);
  assert.equal(
    JSON.parse(await readFile(join(root, '.next-issue/config.json'), 'utf8')).maxCiFixes,
    5,
  );
  assert.match(stdout, new RegExp(`wrote ${join(root, '.next-issue/config.json')}\n`));
  assert.doesNotMatch(stdout, /^kept .*config\.json/m);
  assert.match(stdout, /added \.next-issue\/ to .*info\/exclude/);
  await assertInstalled(join(home, '.claude', 'skills'));
});

test('a user who runs init --force gets the unknown argument error, exit code 1 and the config file unchanged', async () => {
  const home = await tempDir();
  const root = await repository();
  await assert.rejects(
    init(root, home, ['--scope', 'user', '--force']),
    (error: { code: number; stderr: string }) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /Unknown argument: `--force`/);
      return true;
    },
  );
  assert.deepEqual(JSON.parse(await readFile(join(root, CONFIG_FILE), 'utf8')), {
    commands: COMMANDS,
  });
});

test('a user who runs init over unmodified shipped copies from before the ownership marker gets them replaced and keeps their other skills', async () => {
  const home = await tempDir();
  const folder = join(home, '.claude', 'skills');
  for (const name of ['create-issue', 'answer-hand-over']) {
    const target = join(folder, name);
    await cp(join(SKILLS, name), target, { recursive: true });
    await rm(join(target, OWNERSHIP_MARKER), { force: true });
  }
  await mkdir(join(folder, 'mine'));
  await writeFile(join(folder, 'mine', 'SKILL.md'), 'mine');
  const { stdout } = await init(await repository(), home, ['--scope', 'user']);
  await assertInstalled(folder);
  assert.deepEqual((await readdir(join(folder, 'create-issue'))).sort(), [
    OWNERSHIP_MARKER,
    'SKILL.md',
    'template.md',
  ]);
  assert.deepEqual((await readdir(join(folder, 'answer-hand-over'))).sort(), [
    OWNERSHIP_MARKER,
    'SKILL.md',
  ]);
  assert.match(stdout, new RegExp(`^wrote ${join(folder, 'create-issue')}$`, 'm'));
  assert.match(stdout, new RegExp(`^wrote ${join(folder, 'answer-hand-over')}$`, 'm'));
  assert.equal(await readFile(join(folder, 'mine', 'SKILL.md'), 'utf8'), 'mine');
  assert.deepEqual((await readdir(folder)).sort(), ['answer-hand-over', 'create-issue', 'mine']);
});

test('a user with custom create-issue and answer-hand-over skills whose descriptions mention next-issue who runs init keeps both folders unchanged in both folders of the user and project scopes, sees kept for each and exit code 0', async () => {
  for (const scope of ['user', 'project']) {
    const home = await tempDir();
    const root = await repository();
    const base = scope === 'user' ? home : root;
    const skills = new Map<string, string>();
    for (const parent of ['.claude', '.agents']) {
      for (const name of ['create-issue', 'answer-hand-over']) {
        const folder = join(base, parent, 'skills', name);
        const skill = `---\nname: ${name}\ndescription: A custom ${name} skill that works with next-issue.\n---\n\nmine\n`;
        await mkdir(folder, { recursive: true });
        await writeFile(join(folder, 'SKILL.md'), skill);
        await writeFile(join(folder, 'notes.md'), 'mine');
        skills.set(folder, skill);
      }
    }
    const { stdout } = await init(root, home, ['--scope', scope]);
    for (const [folder, skill] of skills) {
      assert.deepEqual((await readdir(folder)).sort(), ['SKILL.md', 'notes.md']);
      assert.equal(await readFile(join(folder, 'SKILL.md'), 'utf8'), skill);
      assert.equal(await readFile(join(folder, 'notes.md'), 'utf8'), 'mine');
      assert.match(stdout, new RegExp(`^kept ${folder}: not a next-issue skill$`, 'm'));
      assert.doesNotMatch(stdout, new RegExp(`wrote ${folder}`));
    }
  }
});

test('a user who runs init when the skill copy fails part way keeps the skill installed before, has no half-written copy left and gets an error and exit code 1', async () => {
  const home = await tempDir();
  const folder = join(home, '.claude', 'skills');
  const createIssue = join(folder, 'create-issue');
  await cp(join(SKILLS, 'create-issue'), createIssue, { recursive: true });
  await rm(join(createIssue, OWNERSHIP_MARKER), { force: true });
  await assert.rejects(
    initOnFullDisk(await repository(), home, ['--scope', 'user']),
    (error: { code: number; stderr: string }) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /^ENOSPC/m);
      return true;
    },
  );
  assert.deepEqual(await readdir(folder), ['create-issue']);
  assert.deepEqual((await readdir(createIssue)).sort(), ['SKILL.md', 'template.md']);
  assert.equal(
    await readFile(join(createIssue, 'SKILL.md'), 'utf8'),
    await readFile(join(SKILLS, 'create-issue', 'SKILL.md'), 'utf8'),
  );
});

test('a user who runs init in a terminal with no --scope is asked where to install the skills, sees both folders of each scope named and gets them in the folders they answer', async () => {
  for (const answer of ['user', 'u', 'project', 'p']) {
    const home = await tempDir();
    const root = await repository();
    await linkedWorktree(root);
    const { stdout } = await initInTerminal(root, home, `${answer}\n`);
    assert.match(stdout, /~\/\.claude\/skills and ~\/\.agents\/skills/);
    assert.match(stdout, /\.claude\/skills and \.agents\/skills of the main worktree/);
    const base = answer.startsWith('u') ? home : root;
    await assertInstalled(join(base, '.claude', 'skills'));
    await assertInstalled(join(base, '.agents', 'skills'));
  }
});

test('a user who runs init in a terminal and gives another answer than user or project gets an error that names them, exit code 1 and nothing written', async () => {
  const home = await tempDir();
  const root = await repository();
  await linkedWorktree(root);
  await assert.rejects(
    initInTerminal(root, home, 'both\n'),
    (error: { code: number; stderr: string }) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /answer user or project/);
      return true;
    },
  );
  await untouched(root, home);
});

test('a user who runs init in a terminal and closes stdin at the scope question gets an error that says no answer came, exit code 1 and nothing written', async () => {
  const home = await tempDir();
  const root = await repository();
  await linkedWorktree(root);
  await assert.rejects(
    initInTerminal(root, home, ''),
    (error: { code: number; stderr: string }) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr, /stdin closed before an answer/);
      return true;
    },
  );
  await untouched(root, home);
});

test('a user who runs init with their own worktree .worktrees/42 keeps it on branch 42 with its edited, untracked and ignored files, and sees no worktree named as removed', async () => {
  const home = await tempDir();
  const root = await repository();
  const { path, assertKept } = await personWorktree(root);
  const { stdout } = await init(root, home, ['--scope', 'user']);
  await assertKept();
  assert.doesNotMatch(stdout, /removed old worktree|could not remove/);
  assert.ok(!stdout.includes(path));
});

async function packageRepository(fields: object, lockfiles: string[] = []): Promise<string> {
  const root = await repository();
  await writeFile(join(root, 'package.json'), JSON.stringify(fields));
  for (const lockfile of lockfiles) {
    await writeFile(join(root, lockfile), '');
  }
  return root;
}

const ALL_SCRIPTS = { format: 'x', typecheck: 'x', lint: 'x', test: 'x' };

async function writtenCommands(root: string): Promise<unknown> {
  return JSON.parse(await readFile(join(root, CONFIG_FILE), 'utf8')).commands;
}

async function assertFailsUnwritten(
  root: string,
  home: string,
  input: string,
  error: RegExp,
): Promise<void> {
  await assert.rejects(
    init(root, home, ['--scope', 'user'], input),
    (failure: { code: number; stderr: string }) => {
      assert.equal(failure.code, 1);
      assert.match(failure.stderr, error);
      return true;
    },
  );
  assert.deepEqual(await writtenCommands(root), COMMANDS);
  assert.deepEqual(await readdir(home), []);
}

test('a user whose package.json names pnpm in packageManager and has the four scripts runs init, accepts every prefill with Enter and gets the pnpm commands in the config file', async () => {
  const home = await tempDir();
  const root = await packageRepository({ packageManager: 'pnpm@9.1.0', scripts: ALL_SCRIPTS }, [
    'package-lock.json',
  ]);
  const { stdout } = await init(root, home, ['--scope', 'user'], '\n\n\n\n\n\n');
  assert.match(stdout, /\(npm\/pnpm\/yarn\/bun\) \[pnpm\]/);
  assert.match(stdout, /\(format\) \[pnpm run format\]/);
  assert.match(stdout, /\(lint\) \[pnpm run lint\]/);
  assert.deepEqual(await writtenCommands(root), {
    setup: 'pnpm install',
    format: 'pnpm run format',
    typecheck: 'pnpm run typecheck',
    lint: 'pnpm run lint',
    test: 'pnpm run test',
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
    const { stdout } = await init(root, home, ['--scope', 'user'], '\n\n\n\n\n\n');
    assert.match(stdout, new RegExp(`\\(npm/pnpm/yarn/bun\\) \\[${manager}\\]`));
    assert.deepEqual(await writtenCommands(root), {
      setup: `${manager} install`,
      format: `${manager} run format`,
      typecheck: `${manager} run typecheck`,
      lint: `${manager} run lint`,
      test: `${manager} run test`,
    });
  }
});

test('a user with a package.json, no lockfile and no packageManager field runs init and sees npm as the package manager prefill', async () => {
  const home = await tempDir();
  const root = await packageRepository({ scripts: ALL_SCRIPTS });
  const { stdout } = await init(root, home, ['--scope', 'user'], '\n\n\n\n\n\n');
  assert.match(stdout, /\(npm\/pnpm\/yarn\/bun\) \[npm\]/);
  assert.equal(((await writtenCommands(root)) as { setup: string }).setup, 'npm install');
});

test('a user with package-lock.json and yarn.lock and no packageManager field runs init, sees both lockfiles named, gets no prefill and on an empty answer exit code 1 and nothing written', async () => {
  const home = await tempDir();
  const root = await packageRepository({ scripts: ALL_SCRIPTS }, [
    'package-lock.json',
    'yarn.lock',
  ]);
  await assert.rejects(
    init(root, home, ['--scope', 'user'], '\n\n\n\n\n\n'),
    (failure: { code: number; stdout: string; stderr: string }) => {
      assert.equal(failure.code, 1);
      assert.match(failure.stdout, /several lockfiles: package-lock\.json, yarn\.lock/);
      assert.doesNotMatch(failure.stdout, /\(npm\/pnpm\/yarn\/bun\) \[/);
      assert.match(failure.stderr, /answer npm, pnpm, yarn or bun/);
      return true;
    },
  );
  assert.deepEqual(await writtenCommands(root), COMMANDS);
  assert.deepEqual(await readdir(home), []);
});

test('a user who answers the package manager question with another name than npm, pnpm, yarn or bun gets exit code 1 and nothing written', async () => {
  const home = await tempDir();
  const root = await packageRepository({ scripts: ALL_SCRIPTS });
  await assertFailsUnwritten(root, home, 'deno\n\n\n\n\n\n', /answer npm, pnpm, yarn or bun/);
});

test('a user whose package.json has no typecheck script runs init and gets no typecheck prefill, so an empty answer fails with exit code 1, while the other questions keep their prefills', async () => {
  const home = await tempDir();
  const root = await packageRepository({
    scripts: { format: 'x', lint: 'x', test: 'x' },
  });
  await assertFailsUnwritten(root, home, '\n\n\n\n\n\n', /typecheck/);
  const { stdout } = await init(root, home, ['--scope', 'user'], '\n\n\ntsc --noEmit\n\n\n');
  assert.match(stdout, /\(typecheck\): /);
  assert.match(stdout, /\(format\) \[npm run format\]/);
  assert.match(stdout, /\(lint\) \[npm run lint\]/);
  assert.deepEqual(await writtenCommands(root), {
    setup: 'npm install',
    format: 'npm run format',
    typecheck: 'tsc --noEmit',
    lint: 'npm run lint',
    test: 'npm run test',
  });
});

test('a user whose package.json has no format script runs init and gets no format prefill, so an empty answer fails with exit code 1, while the other questions keep their prefills', async () => {
  const home = await tempDir();
  const root = await packageRepository({
    scripts: { typecheck: 'x', lint: 'x', test: 'x' },
  });
  await assertFailsUnwritten(root, home, '\n\n\n\n\n\n', /for format/);
  const { stdout } = await init(root, home, ['--scope', 'user'], '\n\nprettier --write .\n\n\n\n');
  assert.match(stdout, /\(format\): /);
  assert.match(stdout, /\(typecheck\) \[npm run typecheck\]/);
  assert.deepEqual(await writtenCommands(root), {
    setup: 'npm install',
    format: 'prettier --write .',
    typecheck: 'npm run typecheck',
    lint: 'npm run lint',
    test: 'npm run test',
  });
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
    ['--scope', 'user'],
    '\nyarn install --immutable\nyarn prettier --write .\n\n\nyarn vitest\n',
  );
  assert.deepEqual(await writtenCommands(root), {
    setup: 'yarn install --immutable',
    format: 'yarn prettier --write .',
    typecheck: 'yarn run typecheck',
    lint: 'yarn run lint',
    test: 'yarn vitest',
  });
});

test('a user with no root package.json runs init and is asked no package manager question and sees no prefill', async () => {
  const home = await tempDir();
  const root = await repository();
  const { stdout } = await init(root, home, ['--scope', 'user']);
  assert.doesNotMatch(stdout, /npm\/pnpm\/yarn\/bun|\[/);
  assert.deepEqual(await writtenCommands(root), ANSWERED);
});
