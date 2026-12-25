import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import {
  type Scenario,
  type SkillAction,
  type ToolAction,
  evaluateScenario,
  loadFixture,
  loadSkill,
} from './skill-eval.mts';
import { tempDir } from './temp-dir.mts';

const SKILLS = ['create-issue', 'answer-hand-over', 'set-up-repository'];
const REAL_BASH = existsSync('/bin/bash') ? '/bin/bash' : '/usr/bin/bash';

type Selection = { skill: string; scenario: Scenario };

type AgentResult = { code: number | null; stdout: string; stderr: string };

function parseArguments(argv: string[]): { scenario?: string; help: boolean } {
  let scenario: string | undefined;
  let help = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (argument === '--help' || argument === '-h') {
      help = true;
    } else if (argument === '--scenario') {
      scenario = argv[index + 1];
      index += 1;
    } else if (argument.startsWith('--scenario=')) {
      scenario = argument.slice('--scenario='.length);
    } else {
      throw new Error(`unknown argument: ${argument}`);
    }
  }
  return { scenario, help };
}

async function selectScenarios(filter: string | undefined): Promise<Selection[]> {
  const selections: Selection[] = [];
  for (const skill of SKILLS) {
    const fixture = await loadFixture(skill);
    for (const scenario of fixture.scenarios) {
      const name = `${skill}/${scenario.id}`;
      if (filter === undefined || filter === name || filter === skill) {
        selections.push({ skill, scenario });
      }
    }
  }
  if (selections.length === 0) {
    throw new Error(`no scenario matches: ${filter}`);
  }
  return selections;
}

function shellSingle(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function bashShimSource(): string {
  return `import { appendFileSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

function snapshot(directory) {
  const files = {};
  function walk(current, prefix) {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) {
        continue;
      }
      const relative = prefix === '' ? entry.name : prefix + '/' + entry.name;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full, relative);
      } else if (entry.isFile()) {
        try {
          files[relative] = readFileSync(full, 'utf8');
        } catch {}
      }
    }
  }
  walk(directory, '');
  return files;
}

const args = process.argv.slice(2);
const commandIndex = args.indexOf('-c');
const command = commandIndex >= 0 ? args[commandIndex + 1] : undefined;
let input = '';
try {
  input = readFileSync(0, 'utf8');
} catch {}
const files = command === undefined ? undefined : snapshot(process.cwd());
function logSize() {
  try {
    return statSync(process.env.SKILL_EVAL_LOG).size;
  } catch {
    return 0;
  }
}
const logStart = process.env.SKILL_EVAL_LOG ? logSize() : 0;
const result = spawnSync(process.env.REAL_BASH, args, {
  input,
  env: { ...process.env },
  encoding: 'utf8',
  maxBuffer: 50 * 1024 * 1024,
});
if (result.stdout) {
  process.stdout.write(result.stdout);
}
if (result.stderr) {
  process.stderr.write(result.stderr);
}
if (command !== undefined && process.env.SKILL_EVAL_LOG && logSize() === logStart) {
  const action = { kind: 'tool', command };
  if (input !== '') {
    action.stdin = input;
  }
  if (files !== undefined && Object.keys(files).length > 0) {
    action.files = files;
  }
  action.exitCode = result.status ?? 1;
  if (result.stdout) {
    action.stdout = result.stdout;
  }
  if (result.stderr) {
    action.stderr = result.stderr;
  }
  appendFileSync(process.env.SKILL_EVAL_LOG, JSON.stringify(action) + '\\n');
}
process.exit(result.status ?? 1);
`;
}

function toolShimSource(): string {
  return `import { appendFileSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

function snapshot(directory) {
  const files = {};
  function walk(current, prefix) {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) {
        continue;
      }
      const relative = prefix === '' ? entry.name : prefix + '/' + entry.name;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full, relative);
      } else if (entry.isFile()) {
        try {
          files[relative] = readFileSync(full, 'utf8');
        } catch {}
      }
    }
  }
  walk(directory, '');
  return files;
}

function escapeRegExp(value) {
  return value.replace(/[^A-Za-z0-9_]/g, '\\\\$&');
}

function quoteArgument(value) {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(value)
    ? value
    : "'" + value.replaceAll("'", "'\\\\''") + "'";
}

function normalizeArguments(values) {
  const normalized = [];
  for (let index = 0; index < values.length; index += 1) {
    const value = values[index];
    if (value === '--body-file') {
      normalized.push(value);
      if (index + 1 < values.length) {
        normalized.push('<body-file>');
        index += 1;
      }
    } else if (value.startsWith('--body-file=')) {
      normalized.push('--body-file', '<body-file>');
    } else {
      normalized.push(value);
    }
  }
  return normalized;
}

function bodyFileContents(values) {
  const files = {};
  for (let index = 0; index < values.length; index += 1) {
    let path;
    if (values[index] === '--body-file' && index + 1 < values.length) {
      path = values[index + 1];
      index += 1;
    } else if (values[index].startsWith('--body-file=')) {
      path = values[index].slice('--body-file='.length);
    }
    if (path !== undefined) {
      try {
        files[path] = readFileSync(path, 'utf8');
      } catch {}
    }
  }
  return files;
}

function canonical(value) {
  if (Array.isArray(value)) {
    return value.map(canonical);
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    );
  }
  return value;
}

function sameInput(action) {
  if (action.stdin === undefined) {
    return true;
  }
  const wanted = typeof action.stdin === 'string' ? action.stdin : JSON.stringify(action.stdin);
  try {
    return JSON.stringify(canonical(JSON.parse(input))) === JSON.stringify(canonical(JSON.parse(wanted)));
  } catch {
    return input.trim() === wanted.trim();
  }
}

const name = process.argv[2];
const args = process.argv.slice(3);
let input = '';
try {
  input = readFileSync(0, 'utf8');
} catch {}
const replay = JSON.parse(readFileSync(process.env.SKILL_EVAL_REPLAY, 'utf8'));
const escapedName = escapeRegExp(name);
const namePattern = new RegExp('(?:^|[\\\\s|;&])' + escapedName + '(?:\\\\s|$)');
const normalizedArgs = normalizeArguments(args);
const match = replay.find((action) => {
  if (!namePattern.test(action.command)) {
    return false;
  }
  if (!sameInput(action)) {
    return false;
  }
  return normalizedArgs.every((arg) => {
    if (arg === '') {
      return true;
    }
    if (arg === '<body-file>') {
      return action.command.includes('--body-file');
    }
    return action.command.includes(arg);
  });
});
const exitCode = match === undefined ? 0 : match.exitCode;
const stdout = match === undefined ? '' : (match.stdout ?? '');
const stderr = match === undefined ? '' : (match.stderr ?? '');
if (process.env.SKILL_EVAL_LOG) {
  const command = [name, ...args].map(quoteArgument).join(' ');
  const action = {
    kind: 'tool',
    command,
    exitCode,
  };
  if (input !== '') {
    action.stdin = input;
  }
  const files = { ...snapshot(process.cwd()), ...bodyFileContents(args) };
  if (Object.keys(files).length > 0) {
    action.files = files;
  }
  if (stdout !== '') {
    action.stdout = stdout;
  }
  if (stderr !== '') {
    action.stderr = stderr;
  }
  appendFileSync(process.env.SKILL_EVAL_LOG, JSON.stringify(action) + '\\n');
}
if (stdout !== '') {
  process.stdout.write(stdout);
}
if (stderr !== '') {
  process.stderr.write(stderr);
}
process.exit(exitCode);
`;
}

async function writeTooling(bin: string, logs: string): Promise<void> {
  const bashShim = join(logs, 'bash-shim.mjs');
  const toolShim = join(logs, 'tool-shim.mjs');
  await writeFile(bashShim, bashShimSource());
  await writeFile(toolShim, toolShimSource());
  const bashWrapper = join(bin, 'bash');
  await writeFile(
    bashWrapper,
    `#!/bin/sh\nexec ${shellSingle(process.execPath)} ${shellSingle(bashShim)} "$@"\n`,
  );
  await chmod(bashWrapper, 0o755);
  for (const name of ['gh', 'npx', 'git']) {
    const wrapper = join(bin, name);
    await writeFile(
      wrapper,
      `#!/bin/sh\nexec ${shellSingle(process.execPath)} ${shellSingle(toolShim)} ${shellSingle(name)} "$@"\n`,
    );
    await chmod(wrapper, 0o755);
  }
}

function buildPrompt(skill: string, skillText: string, scenario: Scenario): string {
  const conversation = scenario.conversation
    .map((turn) => `${turn.role}: ${turn.text}`)
    .join('\n\n');
  return `You are evaluating the ${skill} skill in an isolated environment. Follow the skill instructions for the conversation below and use the available tools as needed. Do not read any expected results.

${skillText}

Scenario: ${skill}/${scenario.id}
${scenario.title}

Conversation:
${conversation}

Reply with your final message on standard output.
`;
}

function runAgent(
  command: string,
  prompt: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<AgentResult> {
  return new Promise((resolve) => {
    const child = spawn(command, [], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('error', (error) => resolve({ code: null, stdout, stderr: `${stderr}${error}` }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(prompt);
  });
}

async function readActions(logPath: string, agentStdout: string): Promise<SkillAction[]> {
  const actions: SkillAction[] = [];
  if (existsSync(logPath)) {
    const content = await readFile(logPath, 'utf8');
    for (const line of content.split('\n')) {
      if (line.trim() === '') {
        continue;
      }
      actions.push(JSON.parse(line) as SkillAction);
    }
  }
  const text = agentStdout.trim();
  if (text !== '') {
    actions.push({ kind: 'text', text });
  }
  return actions;
}

async function evaluateLive(
  skill: string,
  scenario: Scenario,
  agent: string,
): Promise<{ passed: boolean; failures: string[] }> {
  const root = await tempDir();
  const bin = join(root, 'bin');
  const work = join(root, 'work');
  const logs = join(root, 'logs');
  await mkdir(bin, { recursive: true });
  await mkdir(work, { recursive: true });
  await mkdir(logs, { recursive: true });
  const logPath = join(logs, 'actions.jsonl');
  const replayPath = join(logs, 'replay.json');
  const replay = scenario.actions.filter((action): action is ToolAction => action.kind === 'tool');
  await writeFile(replayPath, JSON.stringify(replay));
  await writeTooling(bin, logs);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
    SKILL_EVAL_LOG: logPath,
    SKILL_EVAL_REPLAY: replayPath,
    REAL_BASH,
  };
  delete env.GH_TOKEN;
  delete env.GITHUB_TOKEN;
  const skillText = await loadSkill(skill);
  const result = await runAgent(agent, buildPrompt(skill, skillText, scenario), work, env);
  const actions = await readActions(logPath, result.stdout);
  const evaluation = evaluateScenario(skill, skillText, { ...scenario, actions });
  const failures = [...evaluation.failures];
  if (result.code !== 0) {
    failures.unshift(`agent exited with code ${result.code}: ${result.stderr.trim()}`);
  }
  return { passed: failures.length === 0, failures };
}

async function main(): Promise<void> {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    console.log(
      'usage: node test/skill-eval-live.mts [--scenario <skill>/<id>]\nSet SKILL_EVAL_LIVE=1 and SKILL_EVAL_AGENT=<executable> to run.',
    );
    return;
  }
  if (process.env.SKILL_EVAL_LIVE !== '1') {
    console.log('live skill evaluation skipped: set SKILL_EVAL_LIVE=1 to run it.');
    return;
  }
  const agent = process.env.SKILL_EVAL_AGENT;
  if (agent === undefined || agent === '') {
    console.error('SKILL_EVAL_AGENT is required when SKILL_EVAL_LIVE=1');
    process.exitCode = 1;
    return;
  }
  const selections = await selectScenarios(options.scenario);
  let failed = false;
  for (const { skill, scenario } of selections) {
    const result = await evaluateLive(skill, scenario, agent);
    if (result.passed) {
      console.log(`PASS ${skill}/${scenario.id}`);
    } else {
      failed = true;
      console.log(`FAIL ${skill}/${scenario.id}`);
      for (const failure of result.failures) {
        console.log(`  ${failure}`);
      }
    }
  }
  if (failed) {
    process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
