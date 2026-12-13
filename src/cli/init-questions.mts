import { createInterface } from 'node:readline/promises';
import type { Scope } from '../shared/args.mts';
import { COMMAND_NAMES, type Commands } from '../shared/config.mts';

const SCOPE_QUESTION =
  'Install the skills for the user, in ~/.claude/skills and ~/.agents/skills, or for the project, in .claude/skills and .agents/skills of the main worktree? (user/project) ';

const SCOPES = new Map<string, Scope>([
  ['user', 'user'],
  ['u', 'user'],
  ['project', 'project'],
  ['p', 'project'],
]);

const COMMAND_QUESTIONS: Commands = {
  setup:
    'Shell command that installs the dependencies in a new worktree, or true when there is nothing to install (setup): ',
  format:
    'Shell command that checks the formatting, writes no files and fails on a problem (format): ',
  typecheck: 'Shell command that checks the types and fails on a problem (typecheck): ',
  lint: 'Shell command that runs the linter and fails on a problem (lint): ',
  test: 'Shell command that runs the tests and fails on a problem (test): ',
};

type Ask = (question: string) => Promise<string>;

export async function askInit(
  scope: Scope | undefined,
): Promise<{ scope: Scope; commands: Commands }> {
  if (process.stdin.isTTY !== true) {
    throw new Error('`init` needs a terminal to ask for the commands of the config');
  }
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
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
    return { scope: scope ?? (await askScope(ask)), commands: await askCommands(ask) };
  } finally {
    prompt.close();
  }
}

async function askScope(ask: Ask): Promise<Scope> {
  const answer = (await ask(SCOPE_QUESTION)).toLowerCase();
  const scope = SCOPES.get(answer);
  if (scope === undefined) {
    throw new Error(`answer user or project, not ${JSON.stringify(answer)}`);
  }
  return scope;
}

async function askCommands(ask: Ask): Promise<Commands> {
  const commands: Partial<Commands> = {};
  for (const name of COMMAND_NAMES) {
    const answer = await ask(COMMAND_QUESTIONS[name]);
    if (answer === '') {
      throw new Error(`answer a shell command for ${name}, not an empty line`);
    }
    commands[name] = answer;
  }
  return commands as Commands;
}
