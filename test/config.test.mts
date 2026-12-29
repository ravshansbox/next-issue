import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { CONFIG_FILE } from '../src/shared/config-fields.mts';
import {
  type Config,
  configValueText,
  loadConfig,
  managedLabels,
  type ConfigChange,
  setConfigValue,
  writeDefaultConfig,
} from '../src/shared/config.mts';
import { COMMANDS } from './helpers.mts';
import { keysSorted } from './sorted-keys.mts';
import { tempDir } from './temp-dir.mts';

async function parse(value: Record<string, unknown>): Promise<Config> {
  return loadConfig(await root(JSON.stringify({ commands: COMMANDS, ...value })));
}

async function root(content?: string): Promise<string> {
  const dir = await tempDir();
  await mkdir(join(dir, '.next-issue'));
  if (content !== undefined) {
    await writeFile(join(dir, CONFIG_FILE), content);
  }
  return dir;
}

test('a user with no config file gets an error that names each of the five commands', async () => {
  await expect(loadConfig(await root())).rejects.toThrow(
    expect.objectContaining({
      message: `${CONFIG_FILE} lacks the commands setup, format, typecheck, lint and testChanged. Set each to a shell command, and setup to true when there is nothing to install.`,
    }),
  );
});

test('a user whose config file has no commands gets an error that names each of the five commands', async () => {
  await expect(loadConfig(await root('{}'))).rejects.toThrow(
    /lacks the commands setup, format, typecheck, lint and testChanged\./,
  );
});

test('a user whose commands lack some of the five gets an error that names each missing one', async () => {
  await expect(
    parse({ commands: { setup: 'true', typecheck: 'tsc', testChanged: 'npm test' } }),
  ).rejects.toThrow(/lacks the commands format and lint\./);
  await expect(
    parse({ commands: { setup: 'true', format: 'f', typecheck: 't', testChanged: 'x' } }),
  ).rejects.toThrow(/lacks the command lint\./);
});

test('a user who sets the five commands gets each as written', async () => {
  const commands = {
    setup: 'cargo fetch --locked',
    format: 'cargo fmt --check',
    typecheck: 'cargo check',
    lint: 'cargo clippy -- -D warnings',
    testChanged: 'cargo test --changed',
  };
  expect((await parse({ commands })).commands).toStrictEqual(commands);
});

test('a user whose config lacks only commands.testChanged gets an error that names it as a missing command', async () => {
  const { testChanged: _testChanged, ...commands } = COMMANDS;
  await expect(parse({ commands })).rejects.toThrow(/lacks the command testChanged\./);
});

test('a user whose config still holds commands.test gets an error that names test as an unknown command', async () => {
  await expect(parse({ commands: { ...COMMANDS, test: 'vitest run' } })).rejects.toThrow(
    /unknown command: test$/,
  );
});

test('a user whose commands hold an unknown key, an empty command or are not an object gets an error that names it', async () => {
  await expect(parse({ commands: { ...COMMANDS, build: 'make' } })).rejects.toThrow(
    /unknown command: build/,
  );
  await expect(parse({ commands: { ...COMMANDS, lint: '' } })).rejects.toThrow(
    /commands\.lint must be text that is not empty/,
  );
  await expect(parse({ commands: { ...COMMANDS, testChanged: '' } })).rejects.toThrow(
    /commands\.testChanged must be text that is not empty/,
  );
  await expect(parse({ commands: ['true'] })).rejects.toThrow(/commands must be an object/);
});

test('a user whose config file sets only the commands gets the defaults', async () => {
  const config = await parse({});
  expect(config.remote).toBe('origin');
  expect(config.maxCiFixes).toBe(5);
  expect(config.maxCommitFixes).toBe(10);
  expect(config.concurrency).toBe(1);
  expect(config.huntCap).toBe(1);
  expect(config.huntSeverity).toBe('medium');
  expect(config.agentTimeoutMinutes).toBe(30);
  expect(config.setupTimeoutMinutes).toBe(15);
  expect(config.commandTimeoutMinutes).toBe(10);
  expect(config.diffMaxChars).toBe(60000);
  expect(config.notesMaxChars).toBe(10000);
  expect(config.checksTimeoutMinutes).toBe(30);
  expect(config.formatTimeoutMinutes).toBe(1);
  expect(config.ignoredChecks).toStrictEqual([]);
  expect(config.models).toStrictEqual({});
  expect(config.labels.hunt).toBe('source:hunt');
});

test('the worker loads the config file afresh each time, untouched by changes to an earlier load', async () => {
  const dir = await root(JSON.stringify({ commands: COMMANDS }));
  const first = await loadConfig(dir);
  first.labels.done = 'shipped';
  first.models.fixer = 'm';
  const second = await loadConfig(dir);
  expect(second.labels.done).toBe('status:done');
  expect(second.models).toStrictEqual({});
});

test('a user whose config file sets some fields gets them merged into the defaults', async () => {
  const config = await parse({
    maxCiFixes: 1,
    models: { fixer: 'm' },
    labels: { done: 'shipped', hunt: 'bot' },
  });
  expect(config.maxCiFixes).toBe(1);
  expect(config.maxPreApprovalReviewRounds).toBe(5);
  expect(config.maxPostApprovalReviewRounds).toBe(3);
  expect(config.models).toStrictEqual({ fixer: 'm' });
  expect(config.labels.done).toBe('shipped');
  expect(config.labels.hunt).toBe('bot');
  expect(config.labels.needsHuman).toBe('status:needs-human');
});

test('a user whose config file is broken gets the run stopped', async () => {
  await expect(loadConfig(await root('{ oops'))).rejects.toThrow(/is not valid JSON/);
});

test('a user whose config file cannot be read gets the run stopped', async () => {
  const dir = await root();
  await mkdir(join(dir, CONFIG_FILE));
  await expect(loadConfig(dir)).rejects.toThrow(
    /\.next-issue\/config\.json cannot be read: .*EISDIR/,
  );
});

test('a user who sets a timeout above what a timer can hold gets an error that names the field and its maximum', async () => {
  await expect(parse({ agentTimeoutMinutes: 35792 })).rejects.toThrow(
    /agentTimeoutMinutes must be a whole number from 1 to 35791/,
  );
  await expect(parse({ setupTimeoutMinutes: 35792 })).rejects.toThrow(
    /setupTimeoutMinutes must be a whole number from 1 to 35791/,
  );
  await expect(parse({ commandTimeoutMinutes: 35792 })).rejects.toThrow(
    /commandTimeoutMinutes must be a whole number from 1 to 35791/,
  );
  await expect(parse({ checkTimeoutMinutes: 35792 })).rejects.toThrow(
    /checkTimeoutMinutes must be a whole number from 1 to 35791/,
  );
  await expect(parse({ formatTimeoutMinutes: 35792 })).rejects.toThrow(
    /formatTimeoutMinutes must be a whole number from 1 to 35791/,
  );
  await expect(parse({ checkIntervalSeconds: 2147484 })).rejects.toThrow(
    /checkIntervalSeconds must be a whole number from 1 to 2147483/,
  );
  const config = await parse({
    agentTimeoutMinutes: 35791,
    setupTimeoutMinutes: 35791,
    commandTimeoutMinutes: 35791,
    checkTimeoutMinutes: 35791,
    checkIntervalSeconds: 2147483,
  });
  expect(config.agentTimeoutMinutes).toBe(35791);
  expect(config.checkIntervalSeconds).toBe(2147483);
});

test('a user whose config file holds a field of the wrong type gets the run stopped', async () => {
  await expect(parse({ maxCiFixes: '3' })).rejects.toThrow(
    /maxCiFixes must be a whole number of 0 or more/,
  );
  await expect(parse({ checkIntervalSeconds: 0 })).rejects.toThrow(
    /checkIntervalSeconds must be a whole number from 1/,
  );
  for (const field of ['maxPreApprovalReviewRounds', 'maxPostApprovalReviewRounds']) {
    for (const value of [0, 1.5, '3']) {
      await expect(parse({ [field]: value })).rejects.toThrow(
        new RegExp(`${field} must be a whole number of 1`),
      );
    }
  }
  await expect(parse({ concurrency: 0 })).rejects.toThrow(
    /concurrency must be a whole number of 1/,
  );
  await expect(parse({ huntCap: 0 })).rejects.toThrow(/huntCap must be a whole number of 1/);
  await expect(parse({ diffMaxChars: 0 })).rejects.toThrow(
    /diffMaxChars must be a whole number of 1/,
  );
  await expect(parse({ notesMaxChars: 0 })).rejects.toThrow(
    /notesMaxChars must be a whole number of 1/,
  );
  await expect(parse({ notesMaxChars: 1.5 })).rejects.toThrow(
    /notesMaxChars must be a whole number of 1/,
  );
  await expect(parse({ notesMaxChars: '10000' })).rejects.toThrow(
    /notesMaxChars must be a whole number of 1/,
  );
  await expect(parse({ setupTimeoutMinutes: 0 })).rejects.toThrow(
    /setupTimeoutMinutes must be a whole number from 1/,
  );
  await expect(parse({ formatTimeoutMinutes: 0 })).rejects.toThrow(
    /formatTimeoutMinutes must be a whole number from 1/,
  );
  await expect(parse({ remote: '' })).rejects.toThrow(/remote must be text that is not empty/);
  await expect(parse({ labels: 'none' })).rejects.toThrow(/labels must be an object/);
  await expect(parse({ models: { fixer: '' } })).rejects.toThrow(
    /models.fixer must be text that is not empty/,
  );
});

test('a user whose config file still holds maxReviewRounds gets an error that names the file and both new settings', async () => {
  const loading = parse({ maxReviewRounds: 4 });
  await expect(loading).rejects.toThrow(CONFIG_FILE);
  await expect(loading).rejects.toThrow(/\bmaxReviewRounds\b/);
  await expect(loading).rejects.toThrow(/maxPreApprovalReviewRounds/);
  await expect(loading).rejects.toThrow(/maxPostApprovalReviewRounds/);
});

test('a user who sets both review budgets with set reads them back with get', async () => {
  const dir = await root(JSON.stringify({ commands: COMMANDS }));
  for (const [key, fallback] of [
    ['maxPreApprovalReviewRounds', '5'],
    ['maxPostApprovalReviewRounds', '3'],
  ] as const) {
    expect(await configValueText(dir, key)).toBe(`${fallback}\n`);
    await setConfigValue(dir, key, { kind: 'value', value: '1' });
    expect(await configValueText(dir, key)).toBe('1\n');
    expect((await loadConfig(dir))[key]).toBe(1);
  }
});

test('a user who sets models.reviewer to a list of models gets every model in order', async () => {
  const config = await parse({ models: { reviewer: ['a/one', 'pi:b/two:high'] } });
  expect(config.models.reviewer).toStrictEqual(['a/one', 'pi:b/two:high']);
});

test('a user who sets models.reviewer to an empty list or a list with an invalid entry gets an error that names the field', async () => {
  for (const reviewer of [[], ['a/one', ''], ['a/one', 3], ['a/one', null]]) {
    await expect(parse({ models: { reviewer } })).rejects.toThrow(/models\.reviewer/);
  }
});

test('a user who sets models.hunter to a list, also one with a single entry, gets an error that names the field and says it takes one model', async () => {
  for (const hunter of [['a/one', 'b/two', 'c/three'], ['a/one'], []]) {
    await expect(parse({ models: { hunter } })).rejects.toThrow(/models\.hunter.*one model/);
  }
});

test('a user who sets a list of models for a role other than the reviewer gets an error that names the field', async () => {
  for (const role of ['default', 'qa', 'implementer', 'fixer']) {
    await expect(parse({ models: { [role]: ['a/one'] } })).rejects.toThrow(
      new RegExp(`models\\.${role} must be text`),
    );
  }
});

test('a user who sets checksTimeoutMinutes gets it, and an error that names the field when it is out of range', async () => {
  expect((await parse({ checksTimeoutMinutes: 5 })).checksTimeoutMinutes).toBe(5);
  await expect(parse({ checksTimeoutMinutes: 0 })).rejects.toThrow(
    /checksTimeoutMinutes must be a whole number from 1 to 35791/,
  );
});

test('a user who omits checkIntervalSeconds gets 60 seconds, and a user who sets a valid value gets it', async () => {
  expect((await parse({})).checkIntervalSeconds).toBe(60);
  expect((await parse({ checkIntervalSeconds: 5 })).checkIntervalSeconds).toBe(5);
});

test('a user who sets ignoredChecks gets the check names', async () => {
  const config = await parse({ ignoredChecks: ['release', 'deploy'] });
  expect(config.ignoredChecks).toStrictEqual(['release', 'deploy']);
});

test('a user who sets ignoredChecks to something other than a list of names gets an error that names the field', async () => {
  for (const ignoredChecks of ['release', [''], [3], null]) {
    await expect(parse({ ignoredChecks })).rejects.toThrow(
      /ignoredChecks must be a list of check names that are not empty/,
    );
  }
});

test('a user whose config file holds an unknown field gets the run stopped', async () => {
  await expect(parse({ maxCiFixed: 3 })).rejects.toThrow(/unknown field: maxCiFixed/);
  await expect(parse({ models: { implementor: 'm' } })).rejects.toThrow(
    /unknown model role: implementor/,
  );
  await expect(parse({ labels: { blocked: 'x' } })).rejects.toThrow(/unknown label name: blocked/);
});

test('a user who gives labels.needsHuman and labels.skip the same name gets an error that names both', async () => {
  await expect(parse({ labels: { needsHuman: 'status:blocked' } })).rejects.toThrow(
    /labels\.needsHuman and labels\.skip must be different labels, but both are status:blocked/,
  );
});

test('a user who gives labels.inProgress the ready name in another case gets an error', async () => {
  await expect(
    parse({ labels: { ready: 'Status:Todo', inProgress: 'status:todo' } }),
  ).rejects.toThrow(/labels\.ready and labels\.inProgress must be different labels/);
});

test('a user who gives labels.hunt the name of the done label gets an error that names both', async () => {
  await expect(parse({ labels: { hunt: 'Status:Done' } })).rejects.toThrow(
    /labels\.done and labels\.hunt must be different labels, but both are Status:Done/,
  );
});

test('a user who gives labels.ready a name with a comma gets an error that names the field', async () => {
  await expect(parse({ labels: { ready: 'todo,urgent' } })).rejects.toThrow(
    /labels\.ready must not contain a comma or a double quote/,
  );
});

test('a user who gives labels.skip a name with a double quote gets an error that names the field', async () => {
  await expect(parse({ labels: { skip: 'say "no"' } })).rejects.toThrow(
    /labels\.skip must not contain a comma or a double quote/,
  );
});

test('a user who sets a budget of zero and an empty ready label gets them accepted', async () => {
  const config = await parse({ maxCiFixes: 0, checkGraceSeconds: 0, labels: { ready: '' } });
  expect(config.maxCiFixes).toBe(0);
  expect(config.checkGraceSeconds).toBe(0);
  expect(config.labels.ready).toBe('');
});

test('a user who sets a model role to null gets the default model for it', async () => {
  const config = await parse({ models: { implementer: null, reviewer: null, fixer: 'm' } });
  expect(config.models).toStrictEqual({ fixer: 'm' });
});

test('a user who sets models.default and models.hunter gets both models', async () => {
  const config = await parse({ models: { default: 'a/all', hunter: 'a/hunt' } });
  expect(config.models).toStrictEqual({ default: 'a/all', hunter: 'a/hunt' });
});

test('the worker manages every status label of the default config', async () => {
  const config = await parse({});
  expect(managedLabels(config)).toStrictEqual([
    'status:todo',
    'status:in-progress',
    'status:in-review',
    'status:done',
    'status:needs-human',
  ]);
});

test('a user who runs init gets a config file with only the commands, sorted', async () => {
  const dir = await root();
  const path = await writeDefaultConfig(dir, COMMANDS);
  expect(path).toBe(join(dir, CONFIG_FILE));
  expect(await loadConfig(dir)).toStrictEqual(await parse({}));
  const text = await readFile(path, 'utf8');
  expect(JSON.parse(text)).toStrictEqual({ commands: COMMANDS });
  expect(keysSorted(JSON.parse(text))).toBeTruthy();
  expect(text).toMatch(/\n$/);
});

test('a user who sets pi, claude or codex as cli in the config file gets that CLI', async () => {
  expect((await parse({ cli: 'claude' })).cli).toBe('claude');
  expect((await parse({ cli: 'pi' })).cli).toBe('pi');
  expect((await parse({ cli: 'codex' })).cli).toBe('codex');
});

test('a user who sets another cli in the config file gets an error that names the allowed values', async () => {
  for (const cli of ['gemini', '', 1, null]) {
    await expect(parse({ cli })).rejects.toThrow(
      expect.objectContaining({ message: `${CONFIG_FILE}: cli must be pi, claude or codex.` }),
    );
  }
});

test('a user who sets huntSeverity to high, medium or low gets it, and another value gets an error that names the field and the allowed values', async () => {
  expect((await parse({ huntSeverity: 'high' })).huntSeverity).toBe('high');
  expect((await parse({ huntSeverity: 'medium' })).huntSeverity).toBe('medium');
  expect((await parse({ huntSeverity: 'low' })).huntSeverity).toBe('low');
  for (const huntSeverity of ['critical', 'High', '', 1, null]) {
    await expect(parse({ huntSeverity })).rejects.toThrow(
      expect.objectContaining({
        message: `${CONFIG_FILE}: huntSeverity must be high, medium or low.`,
      }),
    );
  }
});

const SET_FILE = {
  commands: COMMANDS,
  concurrency: 3,
  ignoredChecks: ['build'],
  labels: { done: 'shipped' },
  models: { fixer: 'f' },
};

async function setRoot(): Promise<string> {
  return root(JSON.stringify(SET_FILE));
}

async function fileOf(dir: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(dir, CONFIG_FILE), 'utf8'));
}

async function refusedSet(
  key: string,
  change: Parameters<typeof setConfigValue>[2],
  error: RegExp,
): Promise<void> {
  const dir = await setRoot();
  const before = await readFile(join(dir, CONFIG_FILE), 'utf8');
  await expect(setConfigValue(dir, key, change)).rejects.toThrow(error);
  expect(await readFile(join(dir, CONFIG_FILE), 'utf8')).toBe(before);
}

test('a user who gets a key sees its value, with the default for a key not in the file', async () => {
  const dir = await setRoot();
  expect(await configValueText(dir, 'concurrency')).toBe('3\n');
  expect(await configValueText(dir, 'maxCiFixes')).toBe('5\n');
  expect(await configValueText(dir, 'labels.ready')).toBe('status:todo\n');
  expect(await configValueText(dir, 'labels.done')).toBe('shipped\n');
  expect(await configValueText(dir, 'models.default')).toBe('null\n');
  expect(await configValueText(dir, 'commands.testChanged')).toBe(`${COMMANDS.testChanged}\n`);
  expect(await configValueText(dir, 'ignoredChecks')).toBe('[\n  "build"\n]\n');
});

test('a user who gets huntSeverity sees medium by default, and after setting it to high sees high', async () => {
  const dir = await setRoot();
  expect(await configValueText(dir, 'huntSeverity')).toBe('medium\n');
  await setConfigValue(dir, 'huntSeverity', { kind: 'value', value: 'high' });
  expect(await configValueText(dir, 'huntSeverity')).toBe('high\n');
  expect(await fileOf(dir)).toStrictEqual({ ...SET_FILE, huntSeverity: 'high' });
});

test('a user who sets commands.testChanged writes it, and getting it afterwards returns it', async () => {
  const dir = await setRoot();
  await setConfigValue(dir, 'commands.testChanged', { kind: 'value', value: 'vitest --changed' });
  expect(await fileOf(dir)).toStrictEqual({
    ...SET_FILE,
    commands: { ...COMMANDS, testChanged: 'vitest --changed' },
  });
  expect(await configValueText(dir, 'commands.testChanged')).toBe('vitest --changed\n');
});

test('a user who gets no key sees the whole config with the defaults filled in', async () => {
  const whole = JSON.parse(await configValueText(await setRoot()));
  expect(whole.concurrency).toBe(3);
  expect(whole.maxCiFixes).toBe(5);
  expect(whole.commands).toStrictEqual(COMMANDS);
  expect(whole.labels.done).toBe('shipped');
  expect(whole.labels.ready).toBe('status:todo');
  expect(whole.models).toStrictEqual({
    default: null,
    fixer: 'f',
    hunter: null,
    implementer: null,
    qa: null,
    reviewer: null,
  });
});

test('a user who gets or sets an unknown key gets an error that names it and the file unchanged', async () => {
  for (const key of [
    'foo',
    'labels.blocked',
    'models.implementor',
    'concurrency.x',
    'toString.x',
    'commands.test',
    '',
  ]) {
    await expect(configValueText(await setRoot(), key)).rejects.toThrow(
      new RegExp(`unknown config key: \`${key.replace('.', '\\.')}\``),
    );
    await refusedSet(
      key,
      { kind: 'value', value: 'x' },
      new RegExp(`unknown config key: \`${key.replace('.', '\\.')}\``),
    );
  }
});

test('a user who gets or sets a key with no config file gets an error that says to run init first', async () => {
  const dir = await root();
  const error =
    /\.next-issue\/config\.json does not exist: run `npx -y next-issue@latest init` first/;
  await expect(configValueText(dir)).rejects.toThrow(error);
  await expect(configValueText(dir, 'concurrency')).rejects.toThrow(error);
  await expect(setConfigValue(dir, 'concurrency', { kind: 'value', value: '2' })).rejects.toThrow(
    error,
  );
});

test('a user who sets a number key writes the number and keeps every other key', async () => {
  const dir = await setRoot();
  await setConfigValue(dir, 'concurrency', { kind: 'value', value: '2' });
  expect(await fileOf(dir)).toStrictEqual({ ...SET_FILE, concurrency: 2 });
});

test('a user who sets a number key to text or a number out of range gets an error and the file unchanged', async () => {
  await refusedSet(
    'concurrency',
    { kind: 'value', value: 'abc' },
    /concurrency must be a whole number of 1 or more/,
  );
  for (const value of ['0', '0x3', '1e1', '2.0', ' 2']) {
    await refusedSet(
      'concurrency',
      { kind: 'value', value },
      /concurrency must be a whole number of 1 or more/,
    );
  }
});

test('a user who sets a text key to null writes the text null', async () => {
  const dir = await setRoot();
  await setConfigValue(dir, 'labels.ready', { kind: 'value', value: 'null' });
  expect(await fileOf(dir)).toStrictEqual({
    ...SET_FILE,
    labels: { done: 'shipped', ready: 'null' },
  });
});

test('a user who sets a key in a group missing from the file gets the group with that key', async () => {
  const dir = await root(JSON.stringify({ commands: COMMANDS }));
  await setConfigValue(dir, 'models.implementer', { kind: 'value', value: 'm' });
  expect(await fileOf(dir)).toStrictEqual({ commands: COMMANDS, models: { implementer: 'm' } });
});

test('a user who sets models.qa with the config command reads the model back and can set it to null', async () => {
  const dir = await setRoot();
  await setConfigValue(dir, 'models.qa', { kind: 'value', value: 'a/qa' });
  expect(await configValueText(dir, 'models.qa')).toBe('a/qa\n');
  await setConfigValue(dir, 'models.qa', { kind: 'null' });
  expect(await fileOf(dir)).toStrictEqual({ ...SET_FILE, models: { fixer: 'f', qa: null } });
});

test('a user who sets a model role with --null writes null, and a key that does not allow null gets an error and the file unchanged', async () => {
  const dir = await setRoot();
  await setConfigValue(dir, 'models.implementer', { kind: 'null' });
  expect(await fileOf(dir)).toStrictEqual({
    ...SET_FILE,
    models: { fixer: 'f', implementer: null },
  });
  for (const key of [
    'concurrency',
    'labels.ready',
    'commands.testChanged',
    'ignoredChecks',
    'cli',
  ]) {
    await refusedSet(key, { kind: 'null' }, new RegExp(`\`${key}\` does not take \`null\``));
  }
});

test('a user who sets a required command with --default gets an error that it has none and the file unchanged', async () => {
  for (const name of Object.keys(COMMANDS)) {
    await refusedSet(
      `commands.${name}`,
      { kind: 'default' },
      new RegExp(`\`commands\\.${name}\` has no default`),
    );
  }
});

test('a user who sets a key with --default removes it from the file', async () => {
  const dir = await setRoot();
  for (const key of [
    'concurrency',
    'models.fixer',
    'models.default',
    'labels.done',
    'ignoredChecks',
  ]) {
    await setConfigValue(dir, key, { kind: 'default' });
  }
  for (const key of ['concurrency', 'models.fixer', 'labels.done', 'ignoredChecks']) {
    expect(await fileOf(dir)).not.toHaveProperty(key);
  }
});

test('a user who appends to ignoredChecks adds the value, and appending it again gets an error and the file unchanged', async () => {
  const dir = await setRoot();
  await setConfigValue(dir, 'ignoredChecks', { kind: 'append', value: 'lint' });
  expect(await fileOf(dir)).toStrictEqual({ ...SET_FILE, ignoredChecks: ['build', 'lint'] });
  await refusedSet(
    'ignoredChecks',
    { kind: 'append', value: 'build' },
    /`ignoredChecks` holds `build` already/,
  );
});

test('a user who removes from ignoredChecks drops the value, and removing a missing value gets an error and the file unchanged', async () => {
  const dir = await setRoot();
  await setConfigValue(dir, 'ignoredChecks', { kind: 'remove', value: 'build' });
  expect(await fileOf(dir)).toStrictEqual({ ...SET_FILE, ignoredChecks: [] });
  await refusedSet(
    'ignoredChecks',
    { kind: 'remove', value: 'lint' },
    /`ignoredChecks` does not hold `lint`/,
  );
});

test('a user who sets ignoredChecks to a value gets an error that points to --append and --remove', async () => {
  await refusedSet(
    'ignoredChecks',
    { kind: 'value', value: 'lint' },
    /`ignoredChecks` is a list: use `--append <value>` or `--remove <value>`/,
  );
});

test('a user who appends to or removes from a key that is not a list gets an error and the file unchanged', async () => {
  for (const kind of ['append', 'remove'] as const) {
    await refusedSet(
      'concurrency',
      { kind, value: '2' },
      new RegExp(`\`--${kind}\` works only on a list, and \`concurrency\` is not one`),
    );
  }
});

const LIST_ROLES = ['reviewer'] as const;

async function rootWithModels(models: Record<string, unknown>): Promise<string> {
  return root(JSON.stringify({ commands: COMMANDS, models }));
}

async function refusedModelChange(
  models: Record<string, unknown>,
  key: string,
  change: ConfigChange,
  error: RegExp,
): Promise<void> {
  const dir = await rootWithModels(models);
  const before = await readFile(join(dir, CONFIG_FILE), 'utf8');
  await expect(setConfigValue(dir, key, change)).rejects.toThrow(error);
  expect(await readFile(join(dir, CONFIG_FILE), 'utf8')).toBe(before);
}

for (const role of LIST_ROLES) {
  const key = `models.${role}`;

  test(`a user who appends to a ${key} list gets the model added at the end`, async () => {
    const dir = await rootWithModels({ [role]: ['b', 'a'] });
    await setConfigValue(dir, key, { kind: 'append', value: 'c' });
    expect(await fileOf(dir)).toStrictEqual({
      commands: COMMANDS,
      models: { [role]: ['b', 'a', 'c'] },
    });
  });

  test(`a user who appends to a single ${key} model gets a list of the old model and then the new one`, async () => {
    const dir = await rootWithModels({ [role]: 'b' });
    await setConfigValue(dir, key, { kind: 'append', value: 'a' });
    expect(await fileOf(dir)).toStrictEqual({
      commands: COMMANDS,
      models: { [role]: ['b', 'a'] },
    });
  });

  test(`a user who appends to a null or missing ${key} gets a list with only the new model`, async () => {
    for (const models of [{ [role]: null }, { qa: 'q' }]) {
      const dir = await rootWithModels(models);
      await setConfigValue(dir, key, { kind: 'append', value: 'a' });
      expect(await fileOf(dir)).toStrictEqual({
        commands: COMMANDS,
        models: { ...models, [role]: ['a'] },
      });
    }
  });

  test(`a user who appends a model that ${key} holds already gets an error and the file unchanged`, async () => {
    for (const current of [['a', 'b'], 'a']) {
      await refusedModelChange(
        { [role]: current },
        key,
        { kind: 'append', value: 'a' },
        new RegExp(`\\\`models\\.${role}\\\` holds \\\`a\\\` already`),
      );
    }
  });

  test(`a user who removes a model from a ${key} list keeps the others in order`, async () => {
    const dir = await rootWithModels({ [role]: ['c', 'b', 'a'] });
    await setConfigValue(dir, key, { kind: 'remove', value: 'b' });
    expect(await fileOf(dir)).toStrictEqual({
      commands: COMMANDS,
      models: { [role]: ['c', 'a'] },
    });
  });

  test(`a user who removes the only ${key} model, as a list or a single setting, gets the key deleted`, async () => {
    for (const current of [['a'], 'a']) {
      const dir = await rootWithModels({ qa: 'q', [role]: current });
      await setConfigValue(dir, key, { kind: 'remove', value: 'a' });
      expect(await fileOf(dir)).toStrictEqual({ commands: COMMANDS, models: { qa: 'q' } });
    }
  });

  test(`a user who removes a model that ${key} does not hold gets an error and the file unchanged`, async () => {
    for (const models of [{ [role]: ['a', 'b'] }, { [role]: 'a' }, { [role]: null }, {}]) {
      await refusedModelChange(
        models,
        key,
        { kind: 'remove', value: 'z' },
        new RegExp(`\\\`models\\.${role}\\\` does not hold \\\`z\\\``),
      );
    }
  });

  test(`a user who sets ${key} to one model replaces the whole list`, async () => {
    const dir = await rootWithModels({ [role]: ['a', 'b'] });
    await setConfigValue(dir, key, { kind: 'value', value: 'c' });
    expect(await fileOf(dir)).toStrictEqual({ commands: COMMANDS, models: { [role]: 'c' } });
  });
}

test('a user who appends to or removes from another model role gets an error and the file unchanged', async () => {
  for (const role of ['default', 'qa', 'implementer', 'fixer', 'hunter']) {
    for (const kind of ['append', 'remove'] as const) {
      await refusedModelChange(
        { [role]: 'a' },
        `models.${role}`,
        { kind, value: 'a' },
        new RegExp(`\\\`--${kind}\\\` works only on a list`),
      );
    }
  }
});

for (const change of [
  { kind: 'value', value: 'c' },
  { kind: 'default' },
] satisfies ConfigChange[]) {
  test(`a user whose config holds a models.hunter list corrects it with set and a ${change.kind} change`, async () => {
    const dir = await rootWithModels({ qa: 'q', hunter: ['a', 'b'] });
    await setConfigValue(dir, 'models.hunter', change);
    expect(await fileOf(dir)).toStrictEqual({
      commands: COMMANDS,
      models: change.kind === 'value' ? { qa: 'q', hunter: 'c' } : { qa: 'q' },
    });
  });
}

test('a user who sets a group of keys gets an error that says to set a key inside it', async () => {
  for (const key of ['labels', 'models', 'commands']) {
    await refusedSet(
      key,
      { kind: 'value', value: 'x' },
      new RegExp(`\`${key}\` is a group of keys: set one inside it, such as \`${key}\\.`),
    );
  }
});

test('a user who sets one command while other required commands are missing gets it saved and the others still missing', async () => {
  const dir = await root(JSON.stringify({ commands: { setup: 'true' } }));
  await setConfigValue(dir, 'commands.lint', { kind: 'value', value: 'oxlint' });
  expect(await fileOf(dir)).toStrictEqual({ commands: { setup: 'true', lint: 'oxlint' } });
  await expect(loadConfig(dir)).rejects.toThrow(
    /lacks the commands format, typecheck and testChanged\./,
  );
});

test('a user who sets an unknown key or an invalid value while required commands are missing gets an error that names it and the file unchanged', async () => {
  const dir = await root(JSON.stringify({ commands: { setup: 'true' } }));
  const before = await readFile(join(dir, CONFIG_FILE), 'utf8');
  for (const [key, value, error] of [
    ['commands.build', 'make', /unknown config key: `commands\.build`/],
    ['commands.lint', '', /commands\.lint must be text that is not empty/],
    ['concurrency', 'abc', /concurrency must be a whole number of 1 or more/],
    ['cli', 'other', /cli must be pi, claude or codex/],
  ] as const) {
    await expect(setConfigValue(dir, key, { kind: 'value', value })).rejects.toThrow(error);
  }
  expect(await readFile(join(dir, CONFIG_FILE), 'utf8')).toBe(before);
});
