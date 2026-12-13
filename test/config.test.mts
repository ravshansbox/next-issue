import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { CONFIG_FILE } from '../src/shared/config-fields.mts';
import {
  type Config,
  loadConfig,
  managedLabels,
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
  await assert.rejects(loadConfig(await root()), {
    message: `${CONFIG_FILE} lacks the commands setup, format, typecheck, lint and test. Set each to a shell command, and setup to true when there is nothing to install.`,
  });
});

test('a user whose config file has no commands gets an error that names each of the five commands', async () => {
  await assert.rejects(
    loadConfig(await root('{}')),
    /lacks the commands setup, format, typecheck, lint and test\./,
  );
});

test('a user whose commands lack some of the five gets an error that names each missing one', async () => {
  await assert.rejects(
    parse({ commands: { setup: 'true', typecheck: 'tsc', test: 'npm test' } }),
    /lacks the commands format and lint\./,
  );
  await assert.rejects(
    parse({ commands: { setup: 'true', format: 'f', typecheck: 't', test: 'x' } }),
    /lacks the command lint\./,
  );
});

test('a user who sets the five commands gets each as written', async () => {
  const commands = {
    setup: 'cargo fetch --locked',
    format: 'cargo fmt --check',
    typecheck: 'cargo check',
    lint: 'cargo clippy -- -D warnings',
    test: 'cargo test',
  };
  assert.deepEqual((await parse({ commands })).commands, commands);
});

test('a user whose commands hold an unknown key, an empty command or are not an object gets an error that names it', async () => {
  await assert.rejects(
    parse({ commands: { ...COMMANDS, build: 'make' } }),
    /unknown command: build/,
  );
  await assert.rejects(
    parse({ commands: { ...COMMANDS, lint: '' } }),
    /commands\.lint must be text that is not empty/,
  );
  await assert.rejects(parse({ commands: ['true'] }), /commands must be an object/);
});

test('a user whose config file holds setupCommand gets the unknown field error', async () => {
  await assert.rejects(parse({ setupCommand: 'npm ci' }), /unknown field: setupCommand/);
});

test('a user whose config file sets only the commands gets the defaults', async () => {
  const config = await parse({});
  assert.equal(config.remote, 'origin');
  assert.equal(config.maxCiFixes, 5);
  assert.equal(config.maxCommitFixes, 10);
  assert.equal(config.concurrency, 1);
  assert.equal(config.huntCap, 1);
  assert.equal(config.agentTimeoutMinutes, 30);
  assert.equal(config.setupTimeoutMinutes, 15);
  assert.equal(config.commandTimeoutMinutes, 10);
  assert.equal(config.diffMaxChars, 60000);
  assert.equal(config.notesMaxChars, 10000);
  assert.equal(config.checksTimeoutMinutes, 30);
  assert.equal(config.formatTimeoutMinutes, 1);
  assert.deepEqual(config.ignoredChecks, []);
  assert.deepEqual(config.models, {});
  assert.equal(config.labels.hunt, 'source:hunt');
});

test('the worker loads the config file afresh each time, untouched by changes to an earlier load', async () => {
  const dir = await root(JSON.stringify({ commands: COMMANDS }));
  const first = await loadConfig(dir);
  first.labels.done = 'shipped';
  first.models.fixer = 'm';
  const second = await loadConfig(dir);
  assert.equal(second.labels.done, 'status:done');
  assert.deepEqual(second.models, {});
});

test('a user whose config file sets some fields gets them merged into the defaults', async () => {
  const config = await parse({
    maxCiFixes: 1,
    models: { fixer: 'm' },
    labels: { done: 'shipped', hunt: 'bot' },
  });
  assert.equal(config.maxCiFixes, 1);
  assert.equal(config.maxReviewRounds, 5);
  assert.deepEqual(config.models, { fixer: 'm' });
  assert.equal(config.labels.done, 'shipped');
  assert.equal(config.labels.hunt, 'bot');
  assert.equal(config.labels.needsHuman, 'status:needs-human');
});

test('a user whose config file is broken gets the run stopped', async () => {
  await assert.rejects(loadConfig(await root('{ oops')), /is not valid JSON/);
});

test('a user whose config file cannot be read gets the run stopped', async () => {
  const dir = await root();
  await mkdir(join(dir, CONFIG_FILE));
  await assert.rejects(loadConfig(dir), /\.next-issue\/config\.json cannot be read: .*EISDIR/);
});

test('a user who sets a timeout above what a timer can hold gets an error that names the field and its maximum', async () => {
  await assert.rejects(
    parse({ agentTimeoutMinutes: 35792 }),
    /agentTimeoutMinutes must be a whole number from 1 to 35791/,
  );
  await assert.rejects(
    parse({ setupTimeoutMinutes: 35792 }),
    /setupTimeoutMinutes must be a whole number from 1 to 35791/,
  );
  await assert.rejects(
    parse({ commandTimeoutMinutes: 35792 }),
    /commandTimeoutMinutes must be a whole number from 1 to 35791/,
  );
  await assert.rejects(
    parse({ checkTimeoutMinutes: 35792 }),
    /checkTimeoutMinutes must be a whole number from 1 to 35791/,
  );
  await assert.rejects(
    parse({ formatTimeoutMinutes: 35792 }),
    /formatTimeoutMinutes must be a whole number from 1 to 35791/,
  );
  await assert.rejects(
    parse({ checkIntervalSeconds: 2147484 }),
    /checkIntervalSeconds must be a whole number from 1 to 2147483/,
  );
  const config = await parse({
    agentTimeoutMinutes: 35791,
    setupTimeoutMinutes: 35791,
    commandTimeoutMinutes: 35791,
    checkTimeoutMinutes: 35791,
    checkIntervalSeconds: 2147483,
  });
  assert.equal(config.agentTimeoutMinutes, 35791);
  assert.equal(config.checkIntervalSeconds, 2147483);
});

test('a user whose config file holds a field of the wrong type gets the run stopped', async () => {
  await assert.rejects(
    parse({ maxCiFixes: '3' }),
    /maxCiFixes must be a whole number of 0 or more/,
  );
  await assert.rejects(
    parse({ checkIntervalSeconds: 0 }),
    /checkIntervalSeconds must be a whole number from 1/,
  );
  await assert.rejects(
    parse({ maxReviewRounds: 1.5 }),
    /maxReviewRounds must be a whole number of 1/,
  );
  await assert.rejects(parse({ concurrency: 0 }), /concurrency must be a whole number of 1/);
  await assert.rejects(parse({ huntCap: 0 }), /huntCap must be a whole number of 1/);
  await assert.rejects(parse({ diffMaxChars: 0 }), /diffMaxChars must be a whole number of 1/);
  await assert.rejects(parse({ notesMaxChars: 0 }), /notesMaxChars must be a whole number of 1/);
  await assert.rejects(parse({ notesMaxChars: 1.5 }), /notesMaxChars must be a whole number of 1/);
  await assert.rejects(
    parse({ notesMaxChars: '10000' }),
    /notesMaxChars must be a whole number of 1/,
  );
  await assert.rejects(
    parse({ setupTimeoutMinutes: 0 }),
    /setupTimeoutMinutes must be a whole number from 1/,
  );
  await assert.rejects(
    parse({ formatTimeoutMinutes: 0 }),
    /formatTimeoutMinutes must be a whole number from 1/,
  );
  await assert.rejects(parse({ remote: '' }), /remote must be text that is not empty/);
  await assert.rejects(parse({ labels: 'none' }), /labels must be an object/);
  await assert.rejects(
    parse({ models: { fixer: '' } }),
    /models.fixer must be text that is not empty/,
  );
});

test('a user who sets checks gets an unknown field error', async () => {
  await assert.rejects(parse({ checks: ['npm test'] }), /unknown field: checks/);
});

test('a user who sets checksTimeoutMinutes gets it, and an error that names the field when it is out of range', async () => {
  assert.equal((await parse({ checksTimeoutMinutes: 5 })).checksTimeoutMinutes, 5);
  await assert.rejects(
    parse({ checksTimeoutMinutes: 0 }),
    /checksTimeoutMinutes must be a whole number from 1 to 35791/,
  );
});

test('a user who sets ignoredChecks gets the check names', async () => {
  const config = await parse({ ignoredChecks: ['release', 'deploy'] });
  assert.deepEqual(config.ignoredChecks, ['release', 'deploy']);
});

test('a user who sets ignoredChecks to something other than a list of names gets an error that names the field', async () => {
  for (const ignoredChecks of ['release', [''], [3], null]) {
    await assert.rejects(
      parse({ ignoredChecks }),
      /ignoredChecks must be a list of check names that are not empty/,
    );
  }
});

test('a user whose config file holds an unknown field gets the run stopped', async () => {
  await assert.rejects(parse({ maxCiFixed: 3 }), /unknown field: maxCiFixed/);
  await assert.rejects(parse({ models: { implementor: 'm' } }), /unknown model role: implementor/);
  await assert.rejects(parse({ labels: { blocked: 'x' } }), /unknown label name: blocked/);
});

test('a user who gives labels.needsHuman and labels.skip the same name gets an error that names both', async () => {
  await assert.rejects(
    parse({ labels: { needsHuman: 'status:blocked' } }),
    /labels\.needsHuman and labels\.skip must be different labels, but both are status:blocked/,
  );
});

test('a user who gives labels.inProgress the ready name in another case gets an error', async () => {
  await assert.rejects(
    parse({ labels: { ready: 'Status:Todo', inProgress: 'status:todo' } }),
    /labels\.ready and labels\.inProgress must be different labels/,
  );
});

test('a user who gives labels.hunt the name of the done label gets an error that names both', async () => {
  await assert.rejects(
    parse({ labels: { hunt: 'Status:Done' } }),
    /labels\.done and labels\.hunt must be different labels, but both are Status:Done/,
  );
});

test('a user who gives labels.ready a name with a comma gets an error that names the field', async () => {
  await assert.rejects(
    parse({ labels: { ready: 'todo,urgent' } }),
    /labels\.ready must not contain a comma or a double quote/,
  );
});

test('a user who gives labels.skip a name with a double quote gets an error that names the field', async () => {
  await assert.rejects(
    parse({ labels: { skip: 'say "no"' } }),
    /labels\.skip must not contain a comma or a double quote/,
  );
});

test('a user who sets a budget of zero and an empty ready label gets them accepted', async () => {
  const config = await parse({ maxCiFixes: 0, checkGraceSeconds: 0, labels: { ready: '' } });
  assert.equal(config.maxCiFixes, 0);
  assert.equal(config.checkGraceSeconds, 0);
  assert.equal(config.labels.ready, '');
});

test('a user who sets a model role to null gets the default model for it', async () => {
  const config = await parse({ models: { implementer: null, reviewer: null, fixer: 'm' } });
  assert.deepEqual(config.models, { fixer: 'm' });
});

test('a user who sets models.default and models.hunter gets both models', async () => {
  const config = await parse({ models: { default: 'a/all', hunter: 'a/hunt' } });
  assert.deepEqual(config.models, { default: 'a/all', hunter: 'a/hunt' });
});

test('the worker manages every status label of the default config', async () => {
  const config = await parse({});
  assert.deepEqual(managedLabels(config), [
    'status:todo',
    'status:in-progress',
    'status:in-review',
    'status:done',
    'status:needs-human',
  ]);
});

test('a user who runs init gets a config file that gives the defaults and the commands', async () => {
  const dir = await root();
  const path = await writeDefaultConfig(dir, COMMANDS);
  assert.equal(path, join(dir, CONFIG_FILE));
  assert.deepEqual(await loadConfig(dir), await parse({}));
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).commands, COMMANDS);
  assert.match(await readFile(path, 'utf8'), /\n$/);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).cli, 'pi');
  assert.equal(JSON.parse(await readFile(path, 'utf8')).checks, undefined);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).notesMaxChars, 10000);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).models, {
    default: null,
    implementer: null,
    reviewer: null,
    fixer: null,
    hunter: null,
  });
});

test('a user who runs init finds the keys of the config file sorted at every level', async () => {
  const path = await writeDefaultConfig(await root(), COMMANDS);
  const written = JSON.parse(await readFile(path, 'utf8'));
  assert.ok(keysSorted(written));
  assert.deepEqual(Object.keys(written.labels), [
    'done',
    'hunt',
    'inProgress',
    'inReview',
    'needsHuman',
    'ready',
    'skip',
  ]);
  assert.deepEqual(Object.keys(written.models), [
    'default',
    'fixer',
    'hunter',
    'implementer',
    'reviewer',
  ]);
});

test('a user with no cli in the config file gets the CLI pi, and one who sets claude, pi or codex gets that CLI', async () => {
  assert.equal((await parse({})).cli, 'pi');
  assert.equal((await parse({ cli: 'claude' })).cli, 'claude');
  assert.equal((await parse({ cli: 'pi' })).cli, 'pi');
  assert.equal((await parse({ cli: 'codex' })).cli, 'codex');
});

test('a user who sets another cli in the config file gets an error that names the allowed values', async () => {
  for (const cli of ['gemini', '', 1, null]) {
    await assert.rejects(parse({ cli }), {
      message: `${CONFIG_FILE}: cli must be claude, pi or codex.`,
    });
  }
});
