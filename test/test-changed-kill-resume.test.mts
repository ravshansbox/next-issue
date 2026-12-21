import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, test } from 'vitest';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { harness, roles } from './harness.mts';
import { remoteMain, useGit } from './real-git.mts';
import { tempDir } from './temp-dir.mts';

const modules = {
  ports: new URL('../src/worker/ports.mts', import.meta.url).href,
  harness: new URL('./harness.mts', import.meta.url).href,
  realGit: new URL('./real-git.mts', import.meta.url).href,
};

const CHILD = `
import { PORTS } from ${JSON.stringify(modules.ports)};
import { harness } from ${JSON.stringify(modules.harness)};
import { useGit } from ${JSON.stringify(modules.realGit)};

const root = process.argv[1];
const marker = process.argv[2];
const gate = marker + '.gate';
const testChanged = 'if [ ! -f ' + JSON.stringify(gate) + ' ]; then touch ' + JSON.stringify(gate) + '; exit 0; fi; if [ ! -f ' + JSON.stringify(marker) + ' ]; then touch ' + JSON.stringify(marker) + '; while kill -0 $PPID 2>/dev/null; do sleep 0.05; done; fi';
const t = { onTestFinished: () => undefined };
const target = await harness(t, {
  root,
  config: {
    commands: {
      setup: 'true',
      format: 'true',
      typecheck: 'true',
      lint: 'true',
      test: 'true',
      testChanged,
    },
  },
});
useGit(target, async () => undefined);
Object.assign(target.context.ports, {
  runSetup: PORTS.runSetup,
  runCheck: PORTS.runCheck,
  pushBranch: PORTS.pushBranch,
  fastForwardBase: PORTS.fastForwardBase,
  deleteBranch: PORTS.deleteBranch,
  deleteRemoteBranch: PORTS.deleteRemoteBranch,
});
await target.run();
`;

async function waitForMarker(
  child: ReturnType<typeof spawn>,
  marker: string,
  stderr: () => string,
): Promise<void> {
  const timeoutMs = 60_000;
  let failure: Error | undefined;
  child.once('error', (error) => {
    failure ??= new Error(`worker failed to spawn: ${error.message}\n${stderr()}`);
  });
  child.once('close', (code, signal) => {
    if (!existsSync(marker)) {
      failure ??= new Error(
        `worker exited before ${marker}: code ${code}, signal ${signal}\n${stderr()}`,
      );
    }
  });
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (failure) {
      throw failure;
    }
    if (existsSync(marker)) {
      return;
    }
    await sleep(25);
  }
  if (failure) {
    throw failure;
  }
  if (existsSync(marker)) {
    return;
  }
  throw new Error(`timed out after ${timeoutMs / 1000}s waiting for ${marker}\n${stderr()}`);
}

test(
  'a user whose worker is killed while commands.testChanged runs gets the change landed when the run resumes',
  { timeout: 120_000 },
  async (t) => {
    const { repo, other } = await clones();
    await git(repo.root, 'config', 'user.name', 't');
    await git(repo.root, 'config', 'user.email', 't@t');
    const marker = `${await tempDir()}/test-changed-started`;
    let stderr = '';
    const child = spawn(process.execPath, ['--input-type=module', '-e', CHILD, repo.root, marker], {
      cwd: repo.root,
      env: process.env,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });
    let exited = false;
    const closed = new Promise<void>((resolve) => {
      child.once('close', () => {
        exited = true;
        resolve();
      });
    });
    t.onTestFinished(async () => {
      if (!exited) {
        child.kill('SIGKILL');
        await closed;
      }
    });
    await waitForMarker(child, marker, () => stderr);
    child.kill('SIGKILL');
    await closed;

    const testChanged = [
      `if [ ! -f ${JSON.stringify(marker)} ]; then`,
      `touch ${JSON.stringify(marker)};`,
      'while kill -0 $PPID 2>/dev/null; do sleep 0.05; done;',
      'fi',
    ].join(' ');
    const resumed = await harness(t, {
      root: repo.root,
      config: {
        commands: {
          setup: 'true',
          format: 'true',
          typecheck: 'true',
          lint: 'true',
          test: 'true',
          testChanged,
        },
      },
    });
    useGit(resumed, async () => undefined);
    Object.assign(resumed.context.ports, {
      runSetup: PORTS.runSetup,
      runCheck: PORTS.runCheck,
      pushBranch: PORTS.pushBranch,
      fastForwardBase: PORTS.fastForwardBase,
      deleteBranch: PORTS.deleteBranch,
      deleteRemoteBranch: PORTS.deleteRemoteBranch,
    });
    const report = await resumed.run();
    expect(
      report.outcome,
      JSON.stringify({ reason: report.reason, comments: resumed.comments }),
    ).toBe('done');
    expect(roles(resumed)).toStrictEqual([]);
    const landed = await remoteMain(other);
    const names = (await git(other, 'ls-tree', '--name-only', landed)).split('\n');
    expect(names).toStrictEqual(['a.txt', 'implementer.txt']);
  },
);
