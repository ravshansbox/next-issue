import { chmod, mkdir, realpath, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, vi } from 'vitest';
import { must } from '../src/shared/exec.mts';
import type { WorkerMessage } from '../src/shared/protocol.mts';
import { workerPaths } from '../src/shared/worker-paths.mts';
import { startWorker } from '../src/worker/serve.mts';
import { COMMANDS, writeConfig } from './helpers.mts';
import { tempDir } from './temp-dir.mts';
import { connect, fakeRegistry, fakeRuns } from './worker-harness.mts';
import { stopWorker } from './worker-process.mts';

const CLI = fileURLToPath(new URL('../src/cli.mts', import.meta.url));
const SUCCESSOR = fileURLToPath(new URL('successor-worker.mts', import.meta.url));
const REJECTED = { ...COMMANDS, test: 'true' };

const runOf = (root: string, value: WorkerMessage) =>
  value.type === 'runs' ? value.runs[root] : undefined;

for (const { name, repository, global, reason, upgrades } of [
  {
    name: 'repository config the newer next-issue on npm rejects sees the run go on with the current version and the reason in the worker log',
    repository: REJECTED,
    global: undefined,
    reason: 'unknown command: test',
    upgrades: false,
  },
  {
    name: 'global config the newer next-issue on npm rejects sees the run go on with the current version and the reason in the worker log',
    repository: COMMANDS,
    global: { unknownSetting: true },
    reason: 'unknownSetting',
    upgrades: false,
  },
  {
    name: 'repository config the newer next-issue on npm accepts sees the run move to it',
    repository: COMMANDS,
    global: undefined,
    reason: undefined,
    upgrades: true,
  },
]) {
  test(`a user with a watching run and a ${name}`, async (t) => {
    const bin = await tempDir();
    await writeFile(
      join(bin, 'npx'),
      `#!/bin/sh\nshift 2\n[ "$1" = serve ] && exec '${process.execPath}' '${SUCCESSOR}' 2.1.0\nexec '${process.execPath}' '${CLI}' "$@"\n`,
    );
    await chmod(join(bin, 'npx'), 0o755);
    const home = await tempDir();
    if (global !== undefined) {
      await mkdir(join(home, '.config', 'next-issue'), { recursive: true });
      await writeFile(join(home, '.config', 'next-issue', 'config.json'), JSON.stringify(global));
    }
    vi.stubEnv('HOME', home);
    vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH}`);
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
    t.onTestFinished(() => {
      stderr.mockRestore();
      vi.unstubAllEnvs();
    });
    const root = await realpath(await tempDir('/tmp'));
    await must('git', ['init', '-q'], { cwd: root });
    await writeConfig(root, { commands: repository });
    const registry = await fakeRegistry(t, { version: '2.1.0' });
    const { logPath: _logPath, ...paths } = workerPaths(root);
    const fake = fakeRuns();
    const worker = (await startWorker({
      root,
      ...paths,
      version: '2.0.0',
      runRepo: fake.runRepo,
      registry: registry.url,
    }))!;
    t.onTestFinished(async () => {
      fake.finish();
      await worker.close();
      await stopWorker(root);
    });
    const client = await connect(t, paths.socketPath);
    client.send({ type: 'start', root, args: ['--watch', 'on'] });
    await client.next((value) => runOf(root, value)?.status === 'running');
    await fake.controls().beforeClaim?.();

    expect(fake.controls().interrupts.afterIssue()).toBe(upgrades);
    const log = stderr.mock.calls.map(([text]) => String(text)).join('');
    if (upgrades) {
      expect(log).not.toContain('the worker stays on next-issue');
      await client.close();
      fake.finish();
      await worker.closed;
      const fresh = await connect(t, paths.socketPath);
      expect(await fresh.next((value) => value.type === 'hello')).toStrictEqual({
        type: 'hello',
        version: '2.1.0',
      });
      const resumed = runOf(root, await fresh.next((value) => value.type === 'runs'));
      expect(resumed?.status).toBe('running');
    } else {
      expect(log).toMatch(new RegExp(`the worker stays on next-issue 2\\.0\\.0: .*${reason}`));
    }
  });
}
