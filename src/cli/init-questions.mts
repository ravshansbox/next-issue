import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { CHECKS, COMMAND_NAMES, type Commands } from '../shared/config.mts';
import { hasCode } from '../shared/errors.mts';

const COMMAND_QUESTIONS: Record<(typeof COMMAND_NAMES)[number], string> = {
  setup:
    'Shell command that installs the dependencies in a new worktree, or true when there is nothing to install',
  format: 'Shell command that writes the formatting of the files',
  typecheck: 'Shell command that checks the types and fails on a problem',
  lint: 'Shell command that runs the linter and fails on a problem',
  test: 'Shell command that runs the tests and fails on a problem',
};

const TEST_CHANGED_QUESTION =
  'Optional shell command that runs the tests of the changed files and fails on a problem';

const LEFT_FOR_LATER = ', where an empty answer leaves the command for later';

const NO_TEST_CHANGED = ', where an empty answer means the test command runs instead';

const SCRIPT_COMMANDS = ['format', ...CHECKS] as const;

const NPM_PLACEHOLDER_TEST = 'echo "Error: no test specified" && exit 1';

const PACKAGE_MANAGERS = ['npm', 'pnpm', 'yarn', 'bun'] as const;

type PackageManager = (typeof PACKAGE_MANAGERS)[number];

const PACKAGE_MANAGER_QUESTION = `Package manager that runs the commands (${PACKAGE_MANAGERS.join('/')})`;

const LOCKFILES = new Map<string, PackageManager>([
  ['package-lock.json', 'npm'],
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
]);

type PackageJson = {
  packageManager?: unknown;
  scripts?: Record<string, unknown>;
};

type Package = { packageJson: PackageJson; lockfiles: string[] };

type Ask = (question: string) => Promise<string>;

export async function askInit(root: string): Promise<Partial<Commands>> {
  if (process.stdin.isTTY !== true) {
    throw new Error('`init` needs a terminal to ask for the commands of the config');
  }
  const found = await readPackage(root);
  const prompt = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  const lines = prompt[Symbol.asyncIterator]();
  const ask: Ask = async (question) => {
    prompt.setPrompt(question);
    prompt.prompt();
    const line = await lines.next();
    if (line.done === true) {
      throw new Error('stdin closed before an answer');
    }
    return line.value.trim();
  };
  try {
    return await askCommands(ask, await suggestCommands(ask, found));
  } finally {
    prompt.close();
  }
}

async function readPackageJson(root: string): Promise<PackageJson | undefined> {
  try {
    return JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as PackageJson;
  } catch (error) {
    if (hasCode(error, 'ENOENT')) {
      return undefined;
    }
    throw error;
  }
}

async function readPackage(root: string): Promise<Package | undefined> {
  const packageJson = await readPackageJson(root);
  if (packageJson === undefined) {
    return undefined;
  }
  const entries = new Set(await readdir(root));
  const lockfiles = [...LOCKFILES.keys()].filter((lockfile) => entries.has(lockfile));
  return { packageJson, lockfiles };
}

async function suggestCommands(ask: Ask, found: Package | undefined): Promise<Partial<Commands>> {
  if (found === undefined) {
    return {};
  }
  const manager = await askPackageManager(ask, suggestPackageManager(found));
  const scripts = found.packageJson.scripts ?? {};
  const suggestions: Partial<Commands> = { setup: `${manager} install` };
  for (const name of SCRIPT_COMMANDS) {
    if (
      Object.hasOwn(scripts, name) &&
      !(name === 'test' && scripts.test === NPM_PLACEHOLDER_TEST)
    ) {
      suggestions[name] = `${manager} run ${name}`;
    }
  }
  if (Object.hasOwn(scripts, 'test:changed')) {
    suggestions.testChanged = `${manager} run test:changed`;
  }
  return suggestions;
}

function suggestPackageManager({ packageJson, lockfiles }: Package): PackageManager | undefined {
  const named = String(packageJson.packageManager ?? '').split('@')[0];
  const known = PACKAGE_MANAGERS.find((manager) => manager === named);
  if (known !== undefined) {
    return known;
  }
  const [lockfile, ...others] = lockfiles;
  if (lockfile === undefined) {
    return 'npm';
  }
  if (others.length > 0) {
    process.stdout.write(`found several lockfiles: ${lockfiles.join(', ')}\n`);
    return undefined;
  }
  return LOCKFILES.get(lockfile);
}

async function askPackageManager(
  ask: Ask,
  suggestion: PackageManager | undefined,
): Promise<PackageManager> {
  const answer = (await ask(withSuggestion(PACKAGE_MANAGER_QUESTION, suggestion))).toLowerCase();
  const manager = PACKAGE_MANAGERS.find((name) => name === (answer || suggestion));
  if (manager === undefined) {
    throw new Error(`answer npm, pnpm, yarn or bun, not ${JSON.stringify(answer)}`);
  }
  return manager;
}

function withSuggestion(question: string, suggestion: string | undefined): string {
  return suggestion === undefined ? `${question}: ` : `${question} [${suggestion}]: `;
}

async function askCommands(ask: Ask, suggestions: Partial<Commands>): Promise<Partial<Commands>> {
  const commands: Partial<Commands> = {};
  for (const name of COMMAND_NAMES) {
    const emptyAnswer = suggestions[name] === undefined ? LEFT_FOR_LATER : '';
    const question = `${COMMAND_QUESTIONS[name]}${emptyAnswer} (${name})`;
    const answer =
      (await ask(withSuggestion(question, suggestions[name]))) || (suggestions[name] ?? '');
    if (answer !== '') {
      commands[name] = answer;
    }
  }
  const emptyAnswer = suggestions.testChanged === undefined ? NO_TEST_CHANGED : '';
  const question = `${TEST_CHANGED_QUESTION}${emptyAnswer} (testChanged)`;
  const testChanged =
    (await ask(withSuggestion(question, suggestions.testChanged))) ||
    (suggestions.testChanged ?? '');
  if (testChanged !== '') {
    commands.testChanged = testChanged;
  }
  return commands;
}
