import { execFile } from 'node:child_process';
import { appendFile, chmod, cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';
import { git } from './clones.mts';
import { tempDir } from './temp-dir.mts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SKIPPED = new Set(['.git', '.worktrees', '.next-issue', 'node_modules', 'dist']);

type Fixture = {
  root: string;
  log: string;
};

async function releaseTests(): Promise<string[]> {
  return (await readdir(join(ROOT, '.github/scripts')))
    .filter((name) => name.endsWith('.test.sh'))
    .sort();
}

async function fixture(): Promise<Fixture> {
  const root = await tempDir();
  await cp(ROOT, root, {
    recursive: true,
    filter: (source) => {
      const path = relative(ROOT, source);
      return path === '' || !SKIPPED.has(path.split(sep)[0]!);
    },
  });
  const release = await releaseTests();
  for (const name of release) {
    const path = join(root, '.github/scripts', name);
    await writeFile(
      path,
      `#!/usr/bin/env bash\necho "release ${name}" >> "$TEST_RUN_LOG"\nif [ "\${FAKE_RELEASE_FAIL:-}" = "${name}" ]; then exit 1; fi\nexit 0\n`,
    );
    await chmod(path, 0o755);
  }
  const bin = join(root, 'node_modules/.bin');
  await mkdir(bin, { recursive: true });
  const vitest = join(bin, 'vitest');
  await writeFile(
    vitest,
    '#!/usr/bin/env bash\necho "vitest $*" >> "$TEST_RUN_LOG"\nexit "${FAKE_VITEST_EXIT:-0}"\n',
  );
  await chmod(vitest, 0o755);
  await git(root, 'init', '-q', '-b', 'main');
  await git(root, 'add', '-A');
  await git(root, 'commit', '-q', '-m', 'base');
  const log = join(await tempDir(), 'runs.log');
  return { root, log };
}

async function append(root: string, path: string, text = '\nchanged\n'): Promise<void> {
  await appendFile(join(root, path), text);
}

async function runTestChanged(
  current: Fixture,
  args: string[] = [],
  env: Record<string, string> = {},
): Promise<{ code: number; output: string; log: string }> {
  const { stdout, stderr, code } = await new Promise<{
    stdout: string;
    stderr: string;
    code: number;
  }>((resolve) => {
    execFile(
      'pnpm',
      ['run', 'test:changed', ...args],
      {
        cwd: current.root,
        env: {
          ...process.env,
          pnpm_config_verify_deps_before_run: 'false',
          TEST_RUN_LOG: current.log,
          ...env,
        },
      },
      (error, stdout, stderr) => {
        resolve({
          stdout: String(stdout),
          stderr: String(stderr),
          code: error === null ? 0 : typeof error.code === 'number' ? error.code : 1,
        });
      },
    );
  });
  let log = '';
  try {
    log = await readFile(current.log, 'utf8');
  } catch {
    log = '';
  }
  return { code, output: `${stdout}${stderr}`, log };
}

function vitestLines(log: string): string[] {
  return log
    .split('\n')
    .filter((line) => line.startsWith('vitest '))
    .map((line) => line.trim());
}

function releaseLines(log: string): string[] {
  return log
    .split('\n')
    .filter((line) => line.startsWith('release '))
    .map((line) => line.trim());
}

test('a developer whose change only edits README.md sees pnpm run test:changed succeed without running any tests', async () => {
  const current = await fixture();
  await append(current.root, 'README.md');
  const result = await runTestChanged(current);
  expect(result.code, result.output).toBe(0);
  expect(result.log).toBe('');
});

test('a developer whose change only edits docs/behaviour.md sees pnpm run test:changed succeed without running any tests', async () => {
  const current = await fixture();
  await append(current.root, 'docs/behaviour.md');
  const result = await runTestChanged(current);
  expect(result.code, result.output).toBe(0);
  expect(result.log).toBe('');
});

test('a developer who changes a mapped source file sees pnpm run test:changed run its test without unrelated suites', async () => {
  const current = await fixture();
  await append(current.root, 'src/worker/agent-reply.mts');
  const result = await runTestChanged(current);
  expect(result.code, result.output).toBe(0);
  expect(result.log).toMatch(/agent-reply\.test\.mts/);
  expect(result.log).not.toMatch(/qa\.test\.mts|config\.test\.mts|args\.test\.mts/);
  expect(releaseLines(result.log)).toStrictEqual([]);
});

test('a developer who changes one test file sees pnpm run test:changed run only that test', async () => {
  const current = await fixture();
  await append(current.root, 'test/args.test.mts');
  const result = await runTestChanged(current);
  expect(result.code, result.output).toBe(0);
  expect(result.log).toMatch(/args\.test\.mts/);
  expect(result.log).not.toMatch(/qa\.test\.mts|config\.test\.mts|agent-reply\.test\.mts/);
  expect(releaseLines(result.log)).toStrictEqual([]);
});

test('a developer who changes a release script sees pnpm run test:changed run its release script test without unrelated tests', async () => {
  const current = await fixture();
  await append(current.root, '.github/scripts/check-npm.sh', '\n# changed\n');
  const result = await runTestChanged(current);
  expect(result.code, result.output).toBe(0);
  expect(releaseLines(result.log)).toStrictEqual(['release check-npm.test.sh']);
  expect(vitestLines(result.log)).toStrictEqual([]);
});

test('a developer whose change mixes docs, a test file and a release script sees pnpm run test:changed run the union of affected tests', async () => {
  const current = await fixture();
  await append(current.root, 'README.md');
  await append(current.root, 'test/args.test.mts');
  await append(current.root, '.github/scripts/check-npm.sh', '\n# changed\n');
  const result = await runTestChanged(current);
  expect(result.code, result.output).toBe(0);
  expect(result.log).toMatch(/args\.test\.mts/);
  expect(releaseLines(result.log)).toStrictEqual(['release check-npm.test.sh']);
  expect(result.log).not.toMatch(/qa\.test\.mts|config\.test\.mts|release-bump\.test\.sh/);
});

test('a developer whose change only edits package.json sees pnpm run test:changed succeed without running the full suite', async () => {
  const current = await fixture();
  await append(current.root, 'package.json', '\n');
  const result = await runTestChanged(current);
  expect(result.code, result.output).toBe(0);
  expect(result.log).toBe('');
});

test('a developer whose change adds an unknown file sees pnpm run test:changed succeed without running the full suite', async () => {
  const current = await fixture();
  await writeFile(join(current.root, 'unknown-impact.txt'), 'unknown\n');
  const result = await runTestChanged(current);
  expect(result.code, result.output).toBe(0);
  expect(result.log).toBe('');
});

test('a developer whose change adds an unmapped source file sees pnpm run test:changed succeed without running the full suite', async () => {
  const current = await fixture();
  await writeFile(join(current.root, 'src/worker/unmapped-file.mts'), 'export {};\n');
  const result = await runTestChanged(current);
  expect(result.code, result.output).toBe(0);
  expect(result.log).toBe('');
});

test('a developer who renames a mapped source file to a documentation path sees pnpm run test:changed run the source tests', async () => {
  const current = await fixture();
  await git(current.root, 'mv', 'src/worker/agent-reply.mts', 'docs/agent-reply.md');
  const result = await runTestChanged(current);
  expect(result.code, result.output).toBe(0);
  expect(result.log).toMatch(/agent-reply\.test\.mts/);
  expect(result.log).not.toMatch(/qa\.test\.mts|config\.test\.mts/);
});

test('a developer who deletes a release script test and changes another release script sees pnpm run test:changed run the remaining test without failing', async () => {
  const current = await fixture();
  await rm(join(current.root, '.github/scripts/check-npm.test.sh'));
  await append(current.root, '.github/scripts/release-bump.sh', '\n# changed\n');
  const result = await runTestChanged(current);
  expect(result.code, result.output).toBe(0);
  expect(releaseLines(result.log)).toStrictEqual(['release release-bump.test.sh']);
});

test('a developer who changes src/shared/config.mts sees pnpm run test:changed succeed without running any tests', async () => {
  const current = await fixture();
  await append(current.root, 'src/shared/config.mts');
  const result = await runTestChanged(current);
  expect(result.code, result.output).toBe(0);
  expect(result.log).toBe('');
});

test('a developer whose selected test fails sees pnpm run test:changed exit with a failure', async () => {
  const current = await fixture();
  await append(current.root, 'test/args.test.mts');
  const result = await runTestChanged(current, [], { FAKE_VITEST_EXIT: '1' });
  expect(result.code).not.toBe(0);
  expect(result.log).toMatch(/args\.test\.mts/);
});

test('a developer whose selected release script test fails sees pnpm run test:changed exit with a failure', async () => {
  const current = await fixture();
  await append(current.root, '.github/scripts/check-npm.sh', '\n# changed\n');
  const result = await runTestChanged(current, [], {
    FAKE_RELEASE_FAIL: 'check-npm.test.sh',
  });
  expect(result.code).not.toBe(0);
  expect(result.log).toMatch(/release check-npm\.test\.sh/);
});
