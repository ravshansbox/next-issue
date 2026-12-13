import { mkdir, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  CONFIG_FILE,
  checkNames,
  OLD_CONFIG_FILE,
  record,
  rejectUnknown,
  text,
  whole,
} from './config-fields.mts';
import { MAX_TIMER_MS } from './durations.mts';
import { message, parseJson } from './errors.mts';
import { readTextIfPresent, replaceJson, sortKeys, writeJson } from './files.mts';
import { allOf, oneOf } from './text.mts';

export const CHECKS = ['typecheck', 'lint', 'test'] as const;

export const COMMAND_NAMES = ['setup', 'format', ...CHECKS] as const;

export type Commands = Record<(typeof COMMAND_NAMES)[number], string>;

export const CLIS = ['claude', 'pi', 'codex'] as const;

export type Cli = (typeof CLIS)[number];

export type Config = {
  cli: Cli;
  remote: string;
  issueLimit: number;
  concurrency: number;
  huntCap: number;
  maxCiFixes: number;
  maxCommitFixes: number;
  maxReviewRounds: number;
  checkIntervalSeconds: number;
  checkGraceSeconds: number;
  checkTimeoutMinutes: number;
  agentTimeoutMinutes: number;
  setupTimeoutMinutes: number;
  commandTimeoutMinutes: number;
  logMaxChars: number;
  diffMaxChars: number;
  notesMaxChars: number;
  keepRunDays: number;
  commands: Commands;
  checksTimeoutMinutes: number;
  formatTimeoutMinutes: number;
  ignoredChecks: string[];
  models: {
    default?: string;
    implementer?: string;
    reviewer?: string;
    fixer?: string;
    hunter?: string;
  };
  labels: {
    ready: string;
    inProgress: string;
    inReview: string;
    done: string;
    needsHuman: string;
    skip: string;
    hunt: string;
  };
};

type Defaults = Omit<Config, 'commands'>;

const DEFAULTS: Defaults = {
  cli: 'pi',
  remote: 'origin',
  issueLimit: 100,
  concurrency: 1,
  huntCap: 1,
  maxCiFixes: 5,
  maxCommitFixes: 10,
  maxReviewRounds: 5,
  checkIntervalSeconds: 15,
  checkGraceSeconds: 60,
  checkTimeoutMinutes: 60,
  agentTimeoutMinutes: 30,
  setupTimeoutMinutes: 15,
  commandTimeoutMinutes: 10,
  logMaxChars: 20000,
  diffMaxChars: 60000,
  notesMaxChars: 10000,
  keepRunDays: 7,
  checksTimeoutMinutes: 30,
  formatTimeoutMinutes: 1,
  ignoredChecks: [],
  models: {},
  labels: {
    ready: 'status:todo',
    inProgress: 'status:in-progress',
    inReview: 'status:in-review',
    done: 'status:done',
    needsHuman: 'status:needs-human',
    skip: 'status:blocked',
    hunt: 'source:hunt',
  },
};

function defaults(): Defaults {
  return {
    ...DEFAULTS,
    ignoredChecks: [...DEFAULTS.ignoredChecks],
    models: { ...DEFAULTS.models },
    labels: { ...DEFAULTS.labels },
  };
}

const FIELDS: string[] = [...Object.keys(DEFAULTS), 'commands'];

const MAX_MINUTES = Math.floor(MAX_TIMER_MS / 60_000);
const MAX_SECONDS = Math.floor(MAX_TIMER_MS / 1000);

const WHOLE_FIELDS: Array<[keyof Defaults, number, number?]> = [
  ['issueLimit', 1],
  ['concurrency', 1],
  ['huntCap', 1],
  ['maxCiFixes', 0],
  ['maxCommitFixes', 0],
  ['maxReviewRounds', 1],
  ['checkIntervalSeconds', 1, MAX_SECONDS],
  ['checkGraceSeconds', 0],
  ['checkTimeoutMinutes', 1, MAX_MINUTES],
  ['agentTimeoutMinutes', 1, MAX_MINUTES],
  ['setupTimeoutMinutes', 1, MAX_MINUTES],
  ['commandTimeoutMinutes', 1, MAX_MINUTES],
  ['logMaxChars', 1],
  ['diffMaxChars', 1],
  ['notesMaxChars', 1],
  ['keepRunDays', 0],
  ['checksTimeoutMinutes', 1, MAX_MINUTES],
  ['formatTimeoutMinutes', 1, MAX_MINUTES],
];

const MODEL_ROLES = ['default', 'implementer', 'reviewer', 'fixer', 'hunter'] as const;

const LABEL_NAMES = [
  'ready',
  'inProgress',
  'inReview',
  'done',
  'needsHuman',
  'skip',
  'hunt',
] as const;

const FILE_DEFAULTS = {
  ...defaults(),
  models: Object.fromEntries(MODEL_ROLES.map((role) => [role, null])),
};

function configFile(root: string): string {
  return join(root, CONFIG_FILE);
}

export async function writeDefaultConfig(root: string, commands: Commands): Promise<string> {
  const path = configFile(root);
  await mkdir(dirname(path), { recursive: true });
  await writeJson(path, { ...FILE_DEFAULTS, commands });
  return path;
}

export async function setCommands(path: string, commands: Commands): Promise<void> {
  const file = record(readJson((await readTextIfPresent(path)) ?? ''), 'the file');
  await writeJson(path, { ...file, commands });
}

function readJson(raw: string): unknown {
  return parseJson(raw, (error) => `${CONFIG_FILE} is not valid JSON: ${message(error)}`);
}

export async function moveOldConfig(root: string): Promise<string | undefined> {
  const old = join(root, OLD_CONFIG_FILE);
  if ((await readTextIfPresent(old)) === undefined) {
    return undefined;
  }
  const path = configFile(root);
  await mkdir(dirname(path), { recursive: true });
  await rename(old, path);
  return path;
}

export async function rejectOldConfig(root: string): Promise<void> {
  if ((await readTextIfPresent(join(root, OLD_CONFIG_FILE))) !== undefined) {
    throw new Error(
      `${OLD_CONFIG_FILE} moved to ${CONFIG_FILE}. Run \`npx -y next-issue@latest init\` to move it.`,
    );
  }
}

export async function loadConfig(
  root: string,
  options: { sortFile?: boolean } = {},
): Promise<Config> {
  let raw: string | undefined;
  try {
    raw = await readTextIfPresent(configFile(root));
  } catch (error) {
    throw new Error(`${CONFIG_FILE} cannot be read: ${message(error)}`);
  }
  if (raw === undefined) {
    return parseConfig({});
  }
  const file = readJson(raw);
  const config = parseConfig(file);
  if (options.sortFile === true) {
    await sortConfigFile(root, file as Record<string, unknown>);
  }
  return config;
}

async function sortConfigFile(root: string, file: Record<string, unknown>): Promise<void> {
  const sorted = sortKeys({
    ...file,
    ...(Array.isArray(file.ignoredChecks) && { ignoredChecks: [...file.ignoredChecks].sort() }),
  });
  if (JSON.stringify(sorted) !== JSON.stringify(file)) {
    await replaceJson(configFile(root), sorted);
  }
}

export function parseConfig(value: unknown): Config {
  const file = record(value, 'the file');
  rejectUnknown(file, FIELDS, 'field');
  const config: Config = { ...defaults(), commands: parseCommands(file.commands) };
  if (file.cli !== undefined) {
    config.cli = cliName(file.cli);
  }
  if (file.remote !== undefined) {
    config.remote = text(file.remote, 'remote', false);
  }
  for (const [field, least, most] of WHOLE_FIELDS) {
    if (file[field] !== undefined) {
      (config[field] as number) = whole(file[field], field, least, most);
    }
  }
  if (file.ignoredChecks !== undefined) {
    config.ignoredChecks = checkNames(file.ignoredChecks, 'ignoredChecks');
  }
  if (file.models !== undefined) {
    config.models = parseModels(file.models);
  }
  if (file.labels !== undefined) {
    config.labels = parseLabels(file.labels, config.labels);
  }
  return config;
}

function parseCommands(value: unknown): Commands {
  const commands = value === undefined ? {} : record(value, 'commands');
  rejectUnknown(commands, COMMAND_NAMES, 'command');
  const missing = COMMAND_NAMES.filter((name) => commands[name] === undefined);
  if (missing.length > 0) {
    throw new Error(
      `${CONFIG_FILE} lacks the ${missing.length === 1 ? 'command' : 'commands'} ${allOf(missing)}. Set each to a shell command, and setup to true when there is nothing to install.`,
    );
  }
  return Object.fromEntries(
    COMMAND_NAMES.map((name) => [name, text(commands[name], `commands.${name}`, false)]),
  ) as Commands;
}

function cliName(value: unknown): Cli {
  const found = CLIS.find((cli) => cli === value);
  if (found === undefined) {
    throw new Error(`${CONFIG_FILE}: cli must be ${oneOf(CLIS)}.`);
  }
  return found;
}

function parseModels(value: unknown): Config['models'] {
  const models = record(value, 'models');
  rejectUnknown(models, MODEL_ROLES, 'model role');
  const parsed: Config['models'] = {};
  for (const role of MODEL_ROLES) {
    if (models[role] !== undefined && models[role] !== null) {
      parsed[role] = text(models[role], `models.${role}`, false);
    }
  }
  return parsed;
}

function parseLabels(value: unknown, defaultLabels: Config['labels']): Config['labels'] {
  const labels = record(value, 'labels');
  rejectUnknown(labels, LABEL_NAMES, 'label name');
  const parsed = { ...defaultLabels };
  for (const name of LABEL_NAMES) {
    if (labels[name] !== undefined) {
      parsed[name] = labelName(labels[name], `labels.${name}`, name === 'ready');
    }
  }
  rejectSameLabels(parsed);
  return parsed;
}

function labelName(value: unknown, field: string, allowEmpty: boolean): string {
  const name = text(value, field, allowEmpty);
  if (/[,"]/.test(name)) {
    throw new Error(`${CONFIG_FILE}: ${field} must not contain a comma or a double quote.`);
  }
  return name;
}

function rejectSameLabels(labels: Config['labels']): void {
  const seen = new Map<string, string>();
  for (const name of LABEL_NAMES) {
    if (labels[name] === '') {
      continue;
    }
    const key = labels[name].toLowerCase();
    const other = seen.get(key);
    if (other !== undefined) {
      throw new Error(
        `${CONFIG_FILE}: labels.${other} and labels.${name} must be different labels, but both are ${labels[name]} when case is ignored.`,
      );
    }
    seen.set(key, name);
  }
}

export function managedLabels(config: Config): string[] {
  return LABEL_NAMES.filter((name) => name !== 'skip' && name !== 'hunt').map(
    (name) => config.labels[name],
  );
}
