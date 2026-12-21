import { spawn } from 'node:child_process';
import { access, cp, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type TestContext, test } from 'vitest';
import { fileURLToPath } from 'node:url';
import { must } from '../src/shared/exec.mts';
import { packageVersion } from '../src/shared/version.mts';
import { workerPaths } from '../src/shared/worker-paths.mts';
import { startWorker } from '../src/worker/serve.mts';
import { writeConfig } from './helpers.mts';
import { tempDir } from './temp-dir.mts';

const CLI = fileURLToPath(new URL('../src/cli.mts', import.meta.url));
const SKILLS = fileURLToPath(new URL('../skills/', import.meta.url));
const OWNERSHIP_MARKER = '.next-issue-skill';

function startCommand(t: TestContext, root: string, home: string) {
  const child = spawn(process.execPath, [CLI, 'start'], {
    cwd: root,
    env: { ...process.env, HOME: home },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const exited = new Promise<number | null>((resolve) => child.on('exit', resolve));
  t.onTestFinished(async () => {
    await child.kill('SIGKILL');
  });
  return { child, stdout: () => stdout, stderr: () => stderr, exited };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

test('a user who runs start with no terminal in a repository that tracks a markerless legacy next-issue skill gets exit code 1 and an unchanged skill folder', async (t) => {
  const root = await realpath(await tempDir());
  const home = await realpath(await tempDir());
  await must('git', ['init', '-q'], { cwd: root });
  await must('git', ['config', 'user.name', 't'], { cwd: root });
  await must('git', ['config', 'user.email', 't@t'], { cwd: root });
  await must('git', ['remote', 'add', 'origin', 'git@github.com:acme/legacy.git'], { cwd: root });
  await writeConfig(root);
  const project = join(root, '.claude', 'skills', 'answer-hand-over');
  await cp(join(SKILLS, 'answer-hand-over'), project, { recursive: true });
  await rm(join(project, OWNERSHIP_MARKER), { force: true });
  await writeFile(join(root, 'notes.md'), 'first\n');
  await must('git', ['add', '.'], { cwd: root });
  await must('git', ['commit', '-q', '-m', 'first'], { cwd: root });

  const { socketPath, lockPath } = workerPaths(root);
  const worker = (await startWorker({
    root,
    socketPath,
    lockPath,
    version: await packageVersion(),
    runRepo: async () => 0,
  }))!;
  expect(worker).toBeTruthy();
  t.onTestFinished(async () => {
    await worker.close();
  });

  const started = startCommand(t, root, home);
  expect(await started.exited, started.stderr()).toBe(1);
  expect(started.stderr()).toMatch(
    /git tracks the next-issue skills in \.claude\/skills\/answer-hand-over\/.*`git rm -r --cached -- \.claude\/skills\/answer-hand-over\/`/s,
  );
  expect(await exists(join(project, OWNERSHIP_MARKER))).toBe(false);
  expect(await must('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: root })).toBe(
    '',
  );
});
