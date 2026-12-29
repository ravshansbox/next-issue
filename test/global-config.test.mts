import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { expect, test, type TestContext, vi } from 'vitest';
import { parseArgs } from '../src/shared/args.mts';
import { CONFIG_FILE } from '../src/shared/config-fields.mts';
import { configValueText, loadConfig, setConfigValue } from '../src/shared/config.mts';
import type { Fields } from '../src/shared/render.mts';
import { runsDir } from '../src/shared/state.mts';
import { PORTS } from '../src/worker/ports.mts';
import { runRepo } from '../src/worker/run.mts';
import { onOff } from '../src/worker/switch.mts';
import { idleGh } from './fake-gh.mts';
import { COMMANDS, repository, writeConfig } from './helpers.mts';
import { tempDir } from './temp-dir.mts';

const GLOBAL_PATH = '.config/next-issue/config.json';

async function globalHome(t: TestContext, fields?: Record<string, unknown>): Promise<string> {
  const home = await tempDir();
  vi.stubEnv('HOME', home);
  t.onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  if (fields !== undefined) {
    await writeGlobal(home, JSON.stringify(fields));
  }
  return home;
}

async function writeGlobal(home: string, content: string): Promise<void> {
  const path = join(home, GLOBAL_PATH);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
}

async function root(fields: Record<string, unknown> = {}): Promise<string> {
  const dir = await tempDir();
  await writeConfig(dir, fields);
  return dir;
}

async function fileOf(dir: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(join(dir, CONFIG_FILE), 'utf8'));
}

test('a user with a global file gets its preferences in a repository that omits them', async (t) => {
  await globalHome(t, {
    cli: 'codex',
    concurrency: 4,
    huntSeverity: 'high',
    models: { fixer: 'global/fixer' },
  });
  const config = await loadConfig(await root());
  expect(config.cli).toBe('codex');
  expect(config.concurrency).toBe(4);
  expect(config.huntSeverity).toBe('high');
  expect(config.models).toStrictEqual({ fixer: 'global/fixer' });
  expect(config.maxCiFixes).toBe(5);
});

test('a user whose global file sets both review budgets gets them in a repository that omits them', async (t) => {
  await globalHome(t, { maxPreApprovalReviewRounds: 7, maxPostApprovalReviewRounds: 2 });
  const config = await loadConfig(await root());
  expect(config.maxPreApprovalReviewRounds).toBe(7);
  expect(config.maxPostApprovalReviewRounds).toBe(2);
});

test('a user whose global file still holds maxReviewRounds gets an error that names that file and both new settings', async (t) => {
  const home = await globalHome(t, { maxReviewRounds: 4 });
  const loading = loadConfig(await root());
  await expect(loading).rejects.toThrow(join(home, GLOBAL_PATH));
  await expect(loading).rejects.toThrow(/\bmaxReviewRounds\b/);
  await expect(loading).rejects.toThrow(/maxPreApprovalReviewRounds/);
  await expect(loading).rejects.toThrow(/maxPostApprovalReviewRounds/);
});

test('a user who sets a key in the repository gets it over the global value, even when it equals the built-in default', async (t) => {
  await globalHome(t, { cli: 'codex', concurrency: 4 });
  const config = await loadConfig(await root({ cli: 'pi', concurrency: 1 }));
  expect(config.cli).toBe('pi');
  expect(config.concurrency).toBe(1);
});

test('a user who overrides or nulls a model role in the repository changes only that role', async (t) => {
  await globalHome(t, {
    models: { qa: 'global/qa', fixer: 'global/fixer', hunter: 'global/hunter' },
  });
  const config = await loadConfig(await root({ models: { qa: 'repo/qa', fixer: null } }));
  expect(config.models).toStrictEqual({ qa: 'repo/qa', hunter: 'global/hunter' });
});

test('a user who has only a global file is still told to set up the repository', async (t) => {
  await globalHome(t, { cli: 'codex' });
  const dir = await tempDir();
  await expect(loadConfig(dir)).rejects.toThrow(/lacks the commands setup/);
  await expect(configValueText(dir)).rejects.toThrow(/does not exist: run/);
});

test('a user who gets keys sees the values the worker loads, and reading leaves the repository file as it was', async (t) => {
  await globalHome(t, { cli: 'codex', concurrency: 4, models: { qa: 'global/qa' } });
  const fields = { maxCiFixes: 5, models: { fixer: null } };
  const dir = await root(fields);
  await loadConfig(dir, { sortFile: true });
  expect(await configValueText(dir, 'cli')).toBe('codex\n');
  expect(await configValueText(dir, 'concurrency')).toBe('4\n');
  expect(await configValueText(dir, 'models.qa')).toBe('global/qa\n');
  expect(await configValueText(dir, 'models.fixer')).toBe('null\n');
  expect(JSON.parse(await configValueText(dir))).toMatchObject({
    cli: 'codex',
    concurrency: 4,
    models: { qa: 'global/qa', fixer: null },
  });
  expect(await fileOf(dir)).toStrictEqual({ commands: COMMANDS, ...fields });
});

test('a user who sets a key with --default removes the repository override and sees the global or built-in value', async (t) => {
  await globalHome(t, { concurrency: 4, models: { qa: 'global/qa' } });
  const dir = await root({
    concurrency: 2,
    maxCiFixes: 1,
    models: { qa: 'repo/qa' },
    labels: { done: 'shipped' },
    ignoredChecks: ['build'],
  });
  for (const key of ['concurrency', 'maxCiFixes', 'models.qa', 'labels.done', 'ignoredChecks']) {
    await setConfigValue(dir, key, { kind: 'default' });
  }
  const file = await fileOf(dir);
  for (const key of ['concurrency', 'maxCiFixes', 'models.qa', 'labels.done', 'ignoredChecks']) {
    expect(file).not.toHaveProperty(key);
  }
  expect(await configValueText(dir, 'concurrency')).toBe('4\n');
  expect(await configValueText(dir, 'maxCiFixes')).toBe('5\n');
  expect(await configValueText(dir, 'models.qa')).toBe('global/qa\n');
  expect(await configValueText(dir, 'labels.done')).toBe('status:done\n');
});

test('a user who sets a key in a repository does not get global preferences copied into its file', async (t) => {
  await globalHome(t, { cli: 'codex', models: { qa: 'global/qa' } });
  const dir = await root();
  await setConfigValue(dir, 'models.fixer', { kind: 'value', value: 'repo/fixer' });
  expect(await fileOf(dir)).toStrictEqual({
    commands: COMMANDS,
    models: { fixer: 'repo/fixer' },
  });
});

async function startedRepo(t: TestContext): Promise<string> {
  const dir = await repository('git@github.com:acme/global.git');
  await idleGh(t);
  return dir;
}

const BROKEN_GLOBAL_FILES: Array<[string, string, string]> = [
  ['is not valid JSON', '{ oops', 'JSON'],
  ['holds an unknown key', '{"foo":1}', 'foo'],
  ['holds an invalid value', '{"concurrency":0}', 'concurrency'],
  ['holds commands', JSON.stringify({ commands: COMMANDS }), 'commands'],
  ['holds remote', '{"remote":"upstream"}', 'remote'],
  ['holds labels', '{"labels":{"done":"shipped"}}', 'labels'],
  ['holds ignoredChecks', '{"ignoredChecks":["build"]}', 'ignoredChecks'],
];

for (const [problem, content, named] of BROKEN_GLOBAL_FILES) {
  test(`a user who starts a run while the global file ${problem} sees the run stop with an error that names the global file`, async (t) => {
    const home = await globalHome(t);
    await writeGlobal(home, content);
    const dir = await startedRepo(t);
    const ended = runRepo(dir, parseArgs(['start', '--watch', 'off']), {
      interrupts: { afterIssue: () => false, afterRound: () => false, sleep: async () => false },
      watching: onOff(false),
      output: () => undefined,
    });
    await expect(ended).rejects.toThrow(GLOBAL_PATH);
    await expect(ended).rejects.toThrow(named);
  });
}

async function watchTwoPasses(
  t: TestContext,
  change: string,
): Promise<{ limits: number[]; records: Fields[] }> {
  const home = await globalHome(t, { issueLimit: 7 });
  const dir = await startedRepo(t);
  const limits: number[] = [];
  vi.spyOn(PORTS, 'openIssues').mockImplementation(async (_repo, limit, required) => {
    if (required[0] !== 'status:needs-human') {
      limits.push(limit);
    }
    return [];
  });
  let waits = 0;
  let stopped = false;
  await runRepo(dir, parseArgs(['start', '--watch', 'on']), {
    interrupts: {
      afterIssue: () => stopped,
      afterRound: () => false,
      sleep: async () => {
        waits += 1;
        if (waits === 1) {
          await writeGlobal(home, change);
          limits.length = 0;
          return true;
        }
        stopped = true;
        return false;
      },
    },
    watching: onOff(true),
    output: () => undefined,
  });
  const log = (await readdir(runsDir(dir))).find((name) => name.endsWith('.jsonl'))!;
  const records = (await readFile(join(runsDir(dir), log), 'utf8'))
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Fields);
  return { limits, records };
}

test('a user who changes the global file of a watching run sees the next watch pass use the new value', async (t) => {
  const { limits } = await watchTwoPasses(t, '{"issueLimit":9}');
  expect([...new Set(limits)]).toStrictEqual([9]);
});

test('a user who makes the global file invalid during a watching run sees a warning that names it and the next pass use the last valid value', async (t) => {
  const { limits, records } = await watchTwoPasses(t, '{ oops');
  expect([...new Set(limits)]).toStrictEqual([7]);
  const warning = records.find((record) => record.kind === 'config.invalid');
  expect(JSON.stringify(warning)).toContain(GLOBAL_PATH);
});
