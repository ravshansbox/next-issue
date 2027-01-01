import { accessSync, constants, statSync } from 'node:fs';
import { lstat, mkdir, realpath, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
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
import { prettyJson, readTextIfPresent, replaceJson, sortKeys, unlessMissing } from './files.mts';
import { allOf, oneOf } from './text.mts';

export const CHECKS = ['typecheck', 'lint', 'testChanged'] as const;

export const COMMAND_NAMES = ['setup', 'format', ...CHECKS] as const;

export type Commands = Record<(typeof COMMAND_NAMES)[number], string>;

export const CLIS = ['pi', 'claude', 'codex'] as const;

export type Cli = (typeof CLIS)[number];

export function detectCli(): Cli | undefined {
  const directories = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  return CLIS.find((cli) => directories.some((directory) => isExecutable(join(directory, cli))));
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export const HUNT_SEVERITIES = ['high', 'medium', 'low'] as const;

export type HuntSeverity = (typeof HUNT_SEVERITIES)[number];

export type Config = {
  cli: Cli;
  cliDefaulted?: boolean;
  remote: string;
  issueLimit: number;
  concurrency: number;
  huntCap: number;
  huntSeverity: HuntSeverity;
  maxCiFixes: number;
  maxCommitFixes: number;
  maxPreApprovalReviewRounds: number;
  maxPostApprovalReviewRounds: number;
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
    qa?: string;
    implementer?: string;
    reviewer?: string | string[];
    fixer?: string;
    hunter?: string;
  };
  labels: {
    ready: string;
    inProgress: string;
    inReview: string;
    done: string;
    needsHuman: string;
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
  huntSeverity: 'medium',
  maxCiFixes: 5,
  maxCommitFixes: 10,
  maxPreApprovalReviewRounds: 5,
  maxPostApprovalReviewRounds: 3,
  checkIntervalSeconds: 60,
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

const REPOSITORY_FIELDS = ['commands', 'remote', 'labels', 'ignoredChecks'];

const MAX_MINUTES = Math.floor(MAX_TIMER_MS / 60_000);
const MAX_SECONDS = Math.floor(MAX_TIMER_MS / 1000);

const WHOLE_FIELDS: Array<[keyof Defaults, number, number?]> = [
  ['issueLimit', 1],
  ['concurrency', 1],
  ['huntCap', 1],
  ['maxCiFixes', 0],
  ['maxCommitFixes', 0],
  ['maxPreApprovalReviewRounds', 1],
  ['maxPostApprovalReviewRounds', 1],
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

const MODEL_ROLES = ['default', 'qa', 'implementer', 'reviewer', 'fixer', 'hunter'] as const;

const LABEL_NAMES = ['ready', 'inProgress', 'inReview', 'done', 'needsHuman', 'hunt'] as const;

const FILE_DEFAULTS = {
  ...defaults(),
  models: Object.fromEntries(MODEL_ROLES.map((role) => [role, null])),
};

function configFile(root: string): string {
  return join(root, CONFIG_FILE);
}

export async function writeDefaultConfig(
  root: string,
  commands: Partial<Commands>,
): Promise<string> {
  const path = configFile(root);
  await mkdir(dirname(path), { recursive: true });
  await replaceJson(path, { commands });
  return path;
}

export async function setCommands(path: string, commands: Partial<Commands>): Promise<void> {
  const file = record(readJson((await readTextIfPresent(path)) ?? ''), 'the file');
  await replaceJson(path, { ...file, commands });
}

function readJson(raw: string): Record<string, unknown> {
  return record(
    parseJson(raw, (error) => `${CONFIG_FILE} is not valid JSON: ${message(error)}`),
    'the file',
  );
}

function globalConfigFile(): string {
  return join(homedir(), '.config/next-issue/config.json');
}

async function readGlobalFile(): Promise<Record<string, unknown>> {
  const path = globalConfigFile();
  let raw: string | undefined;
  try {
    raw = await readTextIfPresent(path);
  } catch (error) {
    throw new Error(`${path} cannot be read: ${message(error)}`);
  }
  if (raw === undefined) {
    return {};
  }
  return inGlobalFile(() => readJson(raw));
}

function inGlobalFile<T>(read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw new Error(message(error).replace(CONFIG_FILE, globalConfigFile()));
  }
}

function checkGlobal(file: Record<string, unknown>): Record<string, unknown> {
  return inGlobalFile(() => {
    rejectSkipLabel(file.labels);
    const field = REPOSITORY_FIELDS.find((name) => Object.hasOwn(file, name));
    if (field !== undefined) {
      throw new Error(`${CONFIG_FILE}: ${field} can be set only in a repository.`);
    }
    parseConfig(file, { allowMissingCommands: true });
    return file;
  });
}

async function readGlobalConfig(): Promise<Record<string, unknown>> {
  return checkGlobal(await readGlobalFile());
}

function inherited(
  global: Record<string, unknown>,
  file: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...global,
    ...file,
    models: { ...(global.models as object | undefined), ...(file.models as object | undefined) },
  };
}

export async function moveOldConfig(root: string): Promise<string | undefined> {
  const old = join(root, OLD_CONFIG_FILE);
  if ((await readTextIfPresent(old)) === undefined) {
    return undefined;
  }
  const path = configFile(root);
  await mkdir(dirname(path), { recursive: true });
  await unlessMissing(() => rename(old, path));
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
  options: { sortFile?: boolean; allowMissingCommands?: boolean; skipGlobal?: boolean } = {},
): Promise<Config> {
  let raw: string | undefined;
  try {
    raw = await readTextIfPresent(configFile(root));
  } catch (error) {
    throw new Error(`${CONFIG_FILE} cannot be read: ${message(error)}`);
  }
  const global = options.skipGlobal === true ? {} : await readGlobalConfig();
  if (raw === undefined) {
    return parseConfig({});
  }
  const file = readJson(raw);
  parseConfig(file, options);
  const config = parseConfig(inherited(global, file), options);
  if (options.sortFile === true) {
    await sortConfigFile(root, file);
  }
  return config;
}

export async function loadContextConfig(root: string): Promise<Config> {
  let raw: string | undefined;
  try {
    raw = await readTextIfPresent(configFile(root));
  } catch (error) {
    throw new Error(`${CONFIG_FILE} cannot be read: ${message(error)}`);
  }
  if (raw === undefined) {
    return parseConfig({
      commands: {
        setup: 'true',
        format: 'true',
        typecheck: 'true',
        lint: 'true',
        testChanged: 'true',
      },
    });
  }
  return parseConfig(readJson(raw));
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

export function parseConfig(
  value: unknown,
  options: { allowMissingCommands?: boolean } = {},
): Config {
  const file = record(value, 'the file');
  if (Object.hasOwn(file, 'maxReviewRounds')) {
    throw new Error(
      `${CONFIG_FILE}: maxReviewRounds was replaced by maxPreApprovalReviewRounds and maxPostApprovalReviewRounds.`,
    );
  }
  rejectUnknown(file, FIELDS, 'field');
  const config: Config = { ...defaults(), commands: parseCommands(file.commands, options) };
  config.cliDefaulted = file.cli === undefined;
  config.cli = file.cli === undefined ? (detectCli() ?? config.cli) : cliName(file.cli);
  if (file.huntSeverity !== undefined) {
    config.huntSeverity = huntSeverity(file.huntSeverity);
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

function parseCommands(value: unknown, options: { allowMissingCommands?: boolean }): Commands {
  const commands = value === undefined ? {} : record(value, 'commands');
  rejectUnknown(commands, COMMAND_NAMES, 'command');
  const missing = COMMAND_NAMES.filter((name) => commands[name] === undefined);
  if (missing.length > 0 && options.allowMissingCommands !== true) {
    throw new Error(
      `${CONFIG_FILE} lacks the ${missing.length === 1 ? 'command' : 'commands'} ${allOf(missing)}. Set each to a shell command, and setup to true when there is nothing to install.`,
    );
  }
  return Object.fromEntries(
    COMMAND_NAMES.flatMap((name) =>
      commands[name] === undefined ? [] : [[name, text(commands[name], `commands.${name}`, false)]],
    ),
  ) as Commands;
}

function cliName(value: unknown): Cli {
  const found = CLIS.find((cli) => cli === value);
  if (found === undefined) {
    throw new Error(`${CONFIG_FILE}: cli must be ${oneOf(CLIS)}.`);
  }
  return found;
}

function huntSeverity(value: unknown): HuntSeverity {
  const found = HUNT_SEVERITIES.find((severity) => severity === value);
  if (found === undefined) {
    throw new Error(`${CONFIG_FILE}: huntSeverity must be ${oneOf(HUNT_SEVERITIES)}.`);
  }
  return found;
}

function parseModels(value: unknown): Config['models'] {
  const models = record(value, 'models');
  rejectUnknown(models, MODEL_ROLES, 'model role');
  const parsed: Config['models'] = {};
  for (const role of MODEL_ROLES) {
    const model = models[role];
    if (model === undefined || model === null) {
      continue;
    }
    if (role === 'reviewer' && Array.isArray(model)) {
      parsed[role] = modelList(model, `models.${role}`);
    } else if (role === 'hunter' && Array.isArray(model)) {
      throw new Error(`${CONFIG_FILE}: models.hunter takes one model, not a list.`);
    } else {
      parsed[role] = text(model, `models.${role}`, false);
    }
  }
  return parsed;
}

function modelList(models: unknown[], field: string): string[] {
  if (models.length === 0) {
    throw new Error(`${CONFIG_FILE}: ${field} must not be an empty list.`);
  }
  return models.map((model) => text(model, `${field} entry`, false));
}

function rejectSkipLabel(labels: unknown): void {
  if (typeof labels === 'object' && labels !== null && Object.hasOwn(labels, 'skip')) {
    throw new Error(
      `${CONFIG_FILE}: labels.skip was removed. Remove it, and mark an issue as blocked by another issue to hold it back.`,
    );
  }
}

function parseLabels(value: unknown, defaultLabels: Config['labels']): Config['labels'] {
  const labels = record(value, 'labels');
  rejectSkipLabel(labels);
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
  return LABEL_NAMES.filter((name) => name !== 'hunt').map((name) => config.labels[name]);
}

export function leftoverLabels(config: Config): string[] {
  return managedLabels(config).filter((name) => name !== config.labels.done);
}

export type ConfigChange =
  | { kind: 'value'; value: string }
  | { kind: 'null' }
  | { kind: 'default' }
  | { kind: 'append'; value: string }
  | { kind: 'remove'; value: string };

const GROUPS: Record<string, readonly string[]> = {
  commands: COMMAND_NAMES,
  labels: LABEL_NAMES,
  models: MODEL_ROLES,
};

type ConfigValue = string | number | null | unknown[] | Record<string, unknown>;

type ConfigKey = {
  path: string[];
  kind: 'number' | 'text' | 'list' | 'textOrList' | 'group';
  fallback?: ConfigValue;
};

function configKey(key: string): ConfigKey {
  const path = key.split('.');
  const [field, name] = path;
  const unknown = new Error(`unknown config key: \`${key}\``);
  if (path.length === 2 && Object.hasOwn(GROUPS, field!) && GROUPS[field!]!.includes(name!)) {
    const labels: Record<string, string> = FILE_DEFAULTS.labels;
    const fallback = { commands: undefined, labels: labels[name!], models: null }[field!];
    const takesList = field === 'models' && name === 'reviewer';
    return { path, kind: takesList ? 'textOrList' : 'text', fallback };
  }
  if (path.length !== 1 || !FIELDS.includes(field!)) {
    throw unknown;
  }
  const fallback = FILE_DEFAULTS[field as keyof Defaults] as ConfigValue;
  if (GROUPS[field!] !== undefined) {
    return { path, kind: 'group', fallback };
  }
  if (field === 'ignoredChecks') {
    return { path, kind: 'list', fallback };
  }
  const number = WHOLE_FIELDS.some(([whole]) => whole === field);
  return { path, kind: number ? 'number' : 'text', fallback };
}

async function readConfigFile(root: string): Promise<Record<string, unknown>> {
  const raw = await readTextIfPresent(configFile(root));
  if (raw === undefined) {
    throw new Error(`${CONFIG_FILE} does not exist: run \`npx -y next-issue@latest init\` first`);
  }
  return record(readJson(raw), 'the file');
}

function filledConfig(
  global: Record<string, unknown>,
  file: Record<string, unknown>,
): Record<string, unknown> {
  parseConfig(file);
  const values = inherited(global, file);
  const { cli: _cli, ...fileDefaults } = FILE_DEFAULTS;
  const detected = detectCli();
  return {
    ...fileDefaults,
    ...(detected !== undefined && { cli: detected }),
    ...values,
    labels: { ...FILE_DEFAULTS.labels, ...(values.labels as object | undefined) },
    models: { ...FILE_DEFAULTS.models, ...(values.models as object) },
  };
}

export async function configValueText(
  root: string,
  key?: string,
  options: { showOrigin?: boolean } = {},
): Promise<string> {
  const path = key === undefined ? [] : configKey(key).path;
  const file = await readConfigFile(root);
  const global = await readGlobalConfig();
  const filled = filledConfig(global, file);
  const value = valueAt(filled, path);
  if (path.length > 0 && value === undefined) {
    throw new Error(`\`${key}\` is not set and has no default`);
  }
  return options.showOrigin === true ? originText(filled, file, global, key) : valueText(value);
}

export async function globalValueText(key?: string): Promise<string> {
  const path = key === undefined ? [] : configKey(key).path;
  const value = valueAt(await readGlobalConfig(), path);
  if (value === undefined) {
    throw new Error(`\`${key}\` is not set in ${globalConfigFile()}`);
  }
  return valueText(value);
}

function valueAt(config: Record<string, unknown>, path: string[]): ConfigValue | undefined {
  return path.reduce<ConfigValue | undefined>(
    (group, name) => (group as Record<string, ConfigValue> | undefined)?.[name],
    config,
  );
}

function valueText(value: unknown): string {
  return typeof value === 'string' ? `${value}\n` : prettyJson(sortKeys(value));
}

function originText(
  filled: Record<string, unknown>,
  file: Record<string, unknown>,
  global: Record<string, unknown>,
  key?: string,
): string {
  return Object.entries(sortKeys(filled) as Record<string, unknown>)
    .flatMap(([field, value]) =>
      Object.hasOwn(GROUPS, field)
        ? Object.entries(value as object).map(([name, entry]) => [`${field}.${name}`, entry])
        : [[field, value]],
    )
    .filter(([name]) => key === undefined || name === key || name.startsWith(`${key}.`))
    .map(([name, value]) => {
      const path = (name as string).split('.');
      const origin =
        valueAt(file, path) !== undefined
          ? 'repository'
          : valueAt(global, path) !== undefined
            ? 'global'
            : name === 'cli'
              ? 'auto-detected'
              : 'built-in';
      return `${origin}\t${name}=${typeof value === 'string' ? value : JSON.stringify(value)}\n`;
    })
    .join('');
}

export async function setConfigValue(
  root: string,
  key: string,
  change: ConfigChange,
): Promise<void> {
  const found = configKey(key);
  const changed = changedFile(await readConfigFile(root), key, found, change);
  parseConfig(changed, { allowMissingCommands: true });
  await replaceJson(configFile(root), changed);
}

export async function setGlobalConfigValue(key: string, change: ConfigChange): Promise<void> {
  const found = configKey(key);
  if (REPOSITORY_FIELDS.includes(found.path[0]!)) {
    throw new Error(`\`${key}\` can be set only in a repository`);
  }
  const changed = checkGlobal(changedFile(await readGlobalFile(), key, found, change));
  const path = globalConfigFile();
  await mkdir(dirname(path), { recursive: true });
  await replaceJson(await writablePath(path), changed);
}

async function writablePath(path: string): Promise<string> {
  const target = await unlessMissing(() => realpath(path));
  if (target === undefined && (await unlessMissing(() => lstat(path))) !== undefined) {
    throw new Error(`\`${path}\` links to a missing file: create the file or remove the link`);
  }
  return target ?? path;
}

function changedFile(
  file: Record<string, unknown>,
  key: string,
  found: ConfigKey,
  change: ConfigChange,
): Record<string, unknown> {
  const [field, name] = found.path as [string, string?];
  const group =
    name === undefined ? file : { ...(file[field] as Record<string, unknown> | undefined) };
  const leaf = name ?? field;
  const value = changedValue(key, found, group[leaf], change);
  if (value === undefined) {
    delete group[leaf];
  } else {
    group[leaf] = value;
  }
  const changed = name === undefined ? group : { ...file, [field]: group };
  if (name !== undefined && Object.keys(group).length === 0) {
    delete changed[field];
  }
  return changed;
}

function changedValue(
  key: string,
  found: ConfigKey,
  current: unknown,
  change: ConfigChange,
): ConfigValue | undefined {
  if (found.kind === 'group') {
    throw new Error(
      `\`${key}\` is a group of keys: set one inside it, such as \`${key}.${GROUPS[key]![0]}\``,
    );
  }
  if (change.kind === 'append' || change.kind === 'remove') {
    return changedList(key, found, current, change);
  }
  if (change.kind === 'null') {
    if (found.fallback !== null) {
      throw new Error(`\`${key}\` does not take \`null\`: only \`models.*\` do`);
    }
    return null;
  }
  if (change.kind === 'default') {
    if (found.fallback === undefined) {
      throw new Error(`\`${key}\` has no default`);
    }
    return undefined;
  }
  if (found.kind === 'list') {
    throw new Error(`\`${key}\` is a list: use \`--append <value>\` or \`--remove <value>\``);
  }
  return found.kind === 'number' && /^-?\d+$/.test(change.value)
    ? Number(change.value)
    : change.value;
}

function changedList(
  key: string,
  found: ConfigKey,
  current: unknown,
  change: { kind: 'append' | 'remove'; value: string },
): unknown[] | undefined {
  if (found.kind !== 'list' && found.kind !== 'textOrList') {
    throw new Error(`\`--${change.kind}\` works only on a list, and \`${key}\` is not one`);
  }
  const list: unknown[] = [current ?? []].flat();
  const holds = list.includes(change.value);
  if (change.kind === 'append') {
    if (holds) {
      throw new Error(`\`${key}\` holds \`${change.value}\` already`);
    }
    return [...list, change.value];
  }
  if (!holds) {
    throw new Error(`\`${key}\` does not hold \`${change.value}\``);
  }
  const kept = list.filter((entry) => entry !== change.value);
  return found.kind === 'textOrList' && kept.length === 0 ? undefined : kept;
}
