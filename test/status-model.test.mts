import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { expect, test, type TestContext, vi } from 'vitest';
import { CONFIG_FILE } from '../src/shared/config-fields.mts';
import { packageVersion } from '../src/shared/version.mts';
import { workerPaths } from '../src/shared/worker-paths.mts';
import { PORTS } from '../src/worker/ports.mts';
import { runRepo } from '../src/worker/run.mts';
import { startWorker } from '../src/worker/serve.mts';
import { idleGh } from './fake-gh.mts';
import { result } from './harness.mts';
import { repository, sleep, until, writeConfig } from './helpers.mts';
import { tempDir } from './temp-dir.mts';
import { type Client, connect } from './worker-harness.mts';
import { stopDaemon } from './worker-process.mts';

const CLI = fileURLToPath(new URL('../src/cli.mts', import.meta.url));
const MODEL = 'anthropic/claude-sonnet-5-6';

process.env['HOME'] = await tempDir();

async function cli(command: 'status' | 'workers', cwd: string): Promise<string> {
  const { stdout } = await promisify(execFile)(process.execPath, [CLI, command], { cwd });
  return stdout;
}

async function configuredRoot(t: TestContext, fields: Record<string, unknown>): Promise<string> {
  const root = await repository('git@github.com:acme/model.git');
  await writeConfig(root, fields);
  await idleGh(t);
  return root;
}

function openIssuesSpy(): { labels: string[] } {
  const labels: string[] = [];
  vi.spyOn(PORTS, 'openIssues').mockImplementation(async (_repo, _limit, required) => {
    if (required[0] !== 'status:needs-human') {
      labels.push(required[0]!);
    }
    return [];
  });
  return { labels };
}

async function servedWorker(t: TestContext, root: string, daemon = false) {
  const { socketPath, lockPath } = workerPaths(root);
  const worker = (await startWorker({
    root,
    socketPath,
    lockPath,
    version: await packageVersion(),
    runRepo,
    registry: 'http://127.0.0.1:1/next-issue/latest',
    ...(daemon
      ? { daemonLaunch: { command: process.execPath, args: [CLI, 'daemon'] }, daemonRetryMs: 100 }
      : {}),
  }))!;
  expect(worker).toBeTruthy();
  const client = await connect(t, socketPath);
  t.onTestFinished(async () => {
    client.send({ type: 'stop', root });
    await worker.closed;
  });
  return client;
}

async function waiting(client: Client, root: string): Promise<void> {
  await client.next((value) => value.type === 'runs' && value.runs[root]?.nextLook !== undefined);
}

async function watchingRun(t: TestContext, fields: Record<string, unknown>) {
  const root = await configuredRoot(t, fields);
  const issues = openIssuesSpy();
  const client = await servedWorker(t, root);
  client.send({ type: 'start', root, args: ['--watch', 'on'] });
  await waiting(client, root);
  return { root, client, issues };
}

const shown = [
  {
    name: 'a default model with the CLI prefix of the run sees the model and thinking level without the prefix',
    setting: `pi:${MODEL}:medium`,
    line: `model: ${MODEL}:medium`,
  },
  {
    name: 'a default model prefixed with another CLI sees the model line keep that prefix',
    setting: 'claude:opus:high',
    line: 'model: claude:opus:high',
  },
  {
    name: 'a default model with no thinking level sees the model without one',
    setting: `pi:${MODEL}`,
    line: `model: ${MODEL}`,
  },
];

for (const { name, setting, line } of shown) {
  test(`a user who runs status during a run with ${name} after the cli line`, async (t) => {
    const { root } = await watchingRun(t, { cli: 'pi', models: { default: setting } });
    expect(await cli('status', root)).toContain(`\ncli: pi\n${line}\nstate: running\n`);
  });
}

test('a user who runs status during a run with no default model sees no model line', async (t) => {
  const { root } = await watchingRun(t, { cli: 'pi' });
  const status = await cli('status', root);
  expect(status).toContain('\ncli: pi\nstate: running\n');
  expect(status).not.toContain('model:');
});

test('a user who changes the default model during a run sees status show the loaded value until the worker rereads the config, and keep the last valid value when the config is invalid', async (t) => {
  const { root, client, issues } = await watchingRun(t, {
    cli: 'pi',
    models: { default: `pi:${MODEL}:medium` },
    labels: { ready: 'status:first' },
  });
  const nextPass = async (): Promise<void> => {
    const passes = issues.labels.length;
    client.send({ type: 'start', root, args: [] });
    await until(() => issues.labels.length > passes, 'the next pass');
  };

  await writeConfig(root, {
    cli: 'pi',
    models: { default: `pi:${MODEL}:high` },
    labels: { ready: 'status:second' },
  });
  expect(await cli('status', root)).toContain(`\nmodel: ${MODEL}:medium\n`);

  await nextPass();
  expect(issues.labels.at(-1)).toBe('status:second');
  expect(await cli('status', root)).toContain(`\nmodel: ${MODEL}:high\n`);

  await writeFile(join(root, CONFIG_FILE), '{ oops');
  await nextPass();
  expect(await cli('status', root)).toContain(`\nmodel: ${MODEL}:high\n`);
});

test('a user who switches the CLI during a hunt sees status show the model line after the next cli line', async (t) => {
  const root = await configuredRoot(t, { cli: 'pi', models: { default: `pi:${MODEL}:medium` } });
  openIssuesSpy();
  vi.spyOn(PORTS, 'ensureLabel').mockResolvedValue(undefined);
  vi.spyOn(PORTS, 'huntWorktree').mockResolvedValue({ path: root, commit: 'base' });
  vi.spyOn(PORTS, 'discardChanges').mockResolvedValue(false);
  let hunting = false;
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  vi.spyOn(PORTS, 'runAgent').mockImplementation(async () => {
    hunting = true;
    await held;
    return result('nothing to file');
  });
  const client = await servedWorker(t, root);
  t.onTestFinished(() => release());
  client.send({ type: 'start', root, args: ['--watch', 'on', '--hunt', 'on'] });
  await until(() => hunting, 'the hunt');
  client.send({ type: 'start', root, args: ['--cli', 'claude'] });
  await client.next((value) => value.type === 'runs' && value.runs[root]?.nextCli === 'claude');
  expect(await cli('status', root)).toContain(
    `\ncli: pi\nnext cli: claude\nmodel: ${MODEL}:medium\nstate: running\n`,
  );
});

test('a user who runs workers during runs in two repositories sees the model line of each repository', async (t) => {
  const first = await configuredRoot(t, { cli: 'pi', models: { default: `pi:${MODEL}:medium` } });
  const second = await configuredRoot(t, { cli: 'pi', models: { default: 'claude:opus:high' } });
  openIssuesSpy();
  t.onTestFinished(() => stopDaemon(process.env['HOME']!));
  for (const root of [first, second]) {
    const client = await servedWorker(t, root, true);
    client.send({ type: 'start', root, args: ['--watch', 'on'] });
    await waiting(client, root);
  }
  const block = (root: string, line: string): string =>
    `${root}\n  worker: ${version}\n  cli: pi\n  ${line}\n  state: running\n`;
  const version = await packageVersion();
  let listed = '';
  for (let left = 100; left > 0; left -= 1) {
    listed = await cli('workers', await tempDir());
    if (listed.split('next look in').length === 3) {
      break;
    }
    await sleep(50);
  }
  expect(listed).toContain(block(first, `model: ${MODEL}:medium`));
  expect(listed).toContain(block(second, 'model: claude:opus:high'));
});
