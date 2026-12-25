import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { HARNESS_COMMANDS, harness, ISSUE, roles } from './harness.mts';
import { useGit } from './real-git.mts';
import { tempDir } from './temp-dir.mts';

const SETUP_OUTPUT = 'if [ -f implementer.txt ]; then echo setup > setup-output.txt; fi';

async function switchingRepo(): Promise<{ repoRoot: string; otherTip: string }> {
  const { repo } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  await git(repo.root, 'checkout', '-q', '-b', 'other');
  await writeFile(join(repo.root, 'other.txt'), 'other\n');
  await git(repo.root, 'add', 'other.txt');
  await git(repo.root, 'commit', '-q', '-m', 'other');
  const otherTip = await git(repo.root, 'rev-parse', 'other');
  await git(repo.root, 'checkout', '-q', 'main');
  return { repoRoot: repo.root, otherTip };
}

function observe(path: string): string {
  return `printf '%s %s %s\\n' "$(git branch --show-current)" "$(git rev-parse HEAD)" "$(test -f setup-output.txt && echo setup || echo no-setup)" >> ${JSON.stringify(path)}`;
}

async function snapshot(worktree: string): Promise<Record<string, string>> {
  return {
    branch: await git(worktree, 'branch', '--show-current'),
    head: await git(worktree, 'rev-parse', 'HEAD'),
    setup: existsSync(join(worktree, 'setup-output.txt')) ? 'setup' : 'no-setup',
    temp: existsSync(join(worktree, 'check-temp.txt')) ? 'temp' : 'no-temp',
    changes: await git(worktree, 'status', '--porcelain'),
  };
}

test('a user whose local check switches to another branch gets that branch kept at its tip and the issue branch restored with the setup output for the next check and removed after cleanup', async (t) => {
  const { repoRoot, otherTip } = await switchingRepo();
  const observed = join(await tempDir(), 'observed.txt');
  const target = await harness(t, {
    root: repoRoot,
    config: {
      commands: {
        setup: SETUP_OUTPUT,
        format: 'true',
        typecheck: 'git checkout -q other',
        lint: `${observe(observed)}; test "$(git branch --show-current)" = 7 && test -f setup-output.txt && echo temp > check-temp.txt`,
        test: 'true',
      },
    },
  });
  useGit(target, async () => undefined);
  Object.assign(target.context.ports, {
    runSetup: PORTS.runSetup,
    runCheck: PORTS.runCheck,
  });
  let afterCleanup: Record<string, string> | undefined;
  const pushToBase = target.context.ports.pushToBase;
  target.context.ports.pushToBase = async (worktree, remote, base) => {
    afterCleanup = await snapshot(worktree);
    return pushToBase(worktree, remote, base);
  };
  const report = await target.run();
  expect(report.outcome).toBe('done');
  const [branch, setupHead, setupState] = (await readFile(observed, 'utf8')).trim().split(' ');
  expect(branch).toBe('7');
  expect(setupState).toBe('setup');
  expect(afterCleanup).toStrictEqual({
    branch: '7',
    head: await git(repoRoot, 'rev-parse', `${setupHead}^`),
    setup: 'no-setup',
    temp: 'no-temp',
    changes: '',
  });
  expect(await git(repoRoot, 'rev-parse', 'other')).toBe(otherTip);
});

test('a user whose local check switches to another branch and fails gets that branch kept at its tip and the issue branch restored with the setup output removed before the fixer', async (t) => {
  const { repoRoot, otherTip } = await switchingRepo();
  const observed = join(await tempDir(), 'observed.txt');
  const target = await harness(t, {
    root: repoRoot,
    config: {
      commands: {
        setup: SETUP_OUTPUT,
        format: 'true',
        typecheck: 'git checkout -q other',
        lint: `${observe(observed)}; test "$(git branch --show-current)" = 7 && test -f setup-output.txt && git checkout -q other && echo temp > check-temp.txt && exit 1`,
        test: 'true',
      },
    },
  });
  let fixerState: Record<string, string> | undefined;
  useGit(target, async (worktree) => {
    fixerState = await snapshot(worktree);
  });
  Object.assign(target.context.ports, {
    runSetup: PORTS.runSetup,
    runCheck: PORTS.runCheck,
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  const [branch, setupHead, setupState] = (await readFile(observed, 'utf8')).trim().split(' ');
  expect(branch).toBe('7');
  expect(setupState).toBe('setup');
  expect(fixerState).toStrictEqual({
    branch: '7',
    head: await git(repoRoot, 'rev-parse', `${setupHead}^`),
    setup: 'no-setup',
    temp: 'no-temp',
    changes: '',
  });
  expect(await git(repoRoot, 'rev-parse', 'other')).toBe(otherTip);
});

test('a user with commands in the config and no package.json gets the setup run in the new worktree and after the merge of the base, then setup, typecheck, lint and testChanged run in that order as written before the push, with no format check', async (t) => {
  const commands = {
    setup: 'cargo fetch --locked',
    format: 'cargo fmt --check',
    typecheck: 'cargo check',
    lint: 'cargo clippy -- -D warnings',
    test: 'cargo test',
    testChanged: 'cargo test --changed',
  };
  const target = await harness(t, { config: { commands } });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.setups).toStrictEqual([commands.setup, commands.setup, commands.setup]);
  expect(target.checks).toStrictEqual([
    { command: commands.testChanged, head: '1' },
    { command: commands.typecheck, head: '2' },
    { command: commands.lint, head: '2' },
    { command: commands.testChanged, head: '2' },
  ]);
  expect(
    target.events.filter((record) => record.kind === 'check.end').map((record) => record.cmd),
  ).toStrictEqual([commands.testChanged, commands.typecheck, commands.lint, commands.testChanged]);
  expect(target.landed).toStrictEqual(['2']);
  expect(report.ciFixes).toBe(0);
});

for (const [problem, code, note] of [
  ['fails', 1, /`npm run test` failed with code 1/],
  ['times out', 'timeout', /`npm run test` did not finish in 7 minutes/],
] as const) {
  test(`a user whose config has no commands.testChanged and whose commands.test ${problem} before the push gets nothing pushed`, async (t) => {
    const target = await harness(t, {
      config: { maxCiFixes: 0, checksTimeoutMinutes: 7 },
      checkCodes: [0, 0, 0, code],
    });
    const report = await target.run();
    expect(report.outcome).toBe('needs-human');
    expect(report.reason).toBe('local checks failed: npm run test');
    expect(target.landed).toStrictEqual([]);
    expect(target.checks.map((entry) => entry.command)).toStrictEqual([
      HARNESS_COMMANDS.test,
      HARNESS_COMMANDS.typecheck,
      HARNESS_COMMANDS.lint,
      HARNESS_COMMANDS.test,
    ]);
    expect(target.comments.at(-1)!).toMatch(note);
  });
}

test('a user whose config sets commands.testChanged gets testChanged run as the test check instead of commands.test', async (t) => {
  const commands = {
    setup: 'true',
    format: 'true',
    typecheck: 'tsc --noEmit',
    lint: 'oxlint',
    test: 'vitest run',
    testChanged: 'vitest --changed',
  };
  const target = await harness(t, { config: { commands } });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.checks.map((entry) => entry.command)).toStrictEqual([
    commands.testChanged,
    commands.typecheck,
    commands.lint,
    commands.testChanged,
  ]);
});

test('a user whose check fails gets the fixer with the command and its output, and the fixed change merged, checked again and pushed as one commit', async (t) => {
  const target = await harness(t, {
    config: { commands: { ...HARNESS_COMMANDS, testChanged: 'vitest --changed' } },
    checkCodes: [0, 0, 0, 1],
    implementerText: ['Done.\ncommit: feat: add the flag'],
    fixerText: 'commit: fix: make the test pass',
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer', 'fixer', 'reviewer']);
  const fix = target.prompts.find((entry) => entry.role === 'fixer')!.prompt;
  expect(fix).toMatch(/`vitest --changed` failed/);
  expect(fix).toMatch(/vitest --changed broke/);
  const checks = target.checks.map((entry) => `${entry.command}@${entry.head}`);
  expect(checks).toStrictEqual([
    'vitest --changed@1',
    'npm run typecheck@2',
    'npm run lint@2',
    'vitest --changed@2',
    'npm run typecheck@4',
    'npm run lint@4',
    'vitest --changed@4',
    'npm run typecheck@5',
    'npm run lint@5',
    'vitest --changed@5',
  ]);
  expect(target.baseMerges).toBe(3);
  expect(target.landed).toStrictEqual([target.checks.at(-1)!.head]);
  expect(report.ciFixes).toBe(1);
  expect(target.messages.at(-1)!).toMatch(/^feat: add the flag \(#7\)$/);
  expect(target.closed).toStrictEqual([7]);
});

test('a user whose check keeps failing gets the issue handed over with the command named once the budget runs out, and nothing pushed', async (t) => {
  const target = await harness(t, {
    config: { maxCiFixes: 1, commands: { ...HARNESS_COMMANDS, testChanged: 'vitest --changed' } },
    checkCodes: [0, 0, 0, 1, 0, 0, 1],
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('local checks failed: vitest --changed');
  expect(target.landed).toStrictEqual([]);
  expect(target.reverts).toStrictEqual([]);
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer', 'fixer']);
  expect(target.comments.at(-1)!).toMatch(/`vitest --changed` failed/);
  expect(target.comments.at(-1)!).toMatch(/vitest --changed broke/);
  expect(target.labels.at(-1)!.label).toBe('status:needs-human');
});

test('a user whose configured commands.testChanged fails gets that command named, no fallback to commands.test, and nothing pushed', async (t) => {
  const target = await harness(t, {
    config: {
      maxCiFixes: 0,
      commands: { ...HARNESS_COMMANDS, testChanged: 'vitest --changed' },
    },
    checkCodes: [0, 0, 0, 1],
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('local checks failed: vitest --changed');
  expect(target.checks.map((entry) => entry.command)).toContain('vitest --changed');
  expect(target.checks.map((entry) => entry.command)).not.toContain(HARNESS_COMMANDS.test);
  expect(target.comments.at(-1)!).toMatch(/`vitest --changed` failed/);
  expect(target.landed).toStrictEqual([]);
});

test('a user whose check does not finish in time gets the issue handed over with the timeout named once the budget runs out, and nothing pushed', async (t) => {
  const target = await harness(t, {
    config: { maxCiFixes: 0, checksTimeoutMinutes: 7 },
    checkCodes: [0, 'timeout'],
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('local checks failed: npm run typecheck');
  expect(target.landed).toStrictEqual([]);
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer']);
  expect(target.comments.at(-1)!).toMatch(/`npm run typecheck` did not finish in 7 minutes/);
  expect(target.comments.at(-1)!).toMatch(/npm run typecheck hung/);
});

test('a user whose fixer calls the failed check unrelated gets the issue handed over and nothing pushed', async (t) => {
  const target = await harness(t, {
    checkCodes: [0, 1],
    fixerText: 'unrelated: the test is broken on main',
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('unrelated failure');
  expect(target.landed).toStrictEqual([]);
  expect(target.comments.at(-1)!).toMatch(/`npm run typecheck`/);
});

test('a user who stops the run while a check runs gets nothing pushed, and the next run checks again before the push', async (t) => {
  const first = await harness(t, {});
  const runCheck = first.context.ports.runCheck;
  let started = 0;
  first.context.ports.runCheck = async (...args) => {
    started += 1;
    if (started === 2) {
      first.stopNow();
    }
    return runCheck(...args);
  };
  const report = await first.run();
  expect(report.outcome).toBe('stopped');
  expect(first.landed).toStrictEqual([]);
  const saved = (await first.state())!;
  expect(saved.phase).toBe('approved');
  expect(saved.ciFixes).toBe(0);
  const next = await harness(t, {
    root: first.context.repo.root,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    head: Number(saved.branchHead),
  });
  expect((await next.run()).outcome).toBe('done');
  expect(roles(next)).toStrictEqual([]);
  expect(next.checks.length).toBe(3);
  expect(next.landed).toStrictEqual([next.checks[0]!.head]);
});

test('a user whose check command writes to stdout and stderr gets both in its output with the exit code', async () => {
  const result = await PORTS.runCheck('echo out; echo err >&2; exit 3', await tempDir(), 10_000);
  expect(result.code).toBe(3);
  expect(result.timedOut).toBe(false);
  expect(result.output).toMatch(/out\nerr/);
});

test('a user whose check command runs past its timeout gets it killed and reported as timed out', async () => {
  const started = Date.now();
  const result = await PORTS.runCheck('echo started; sleep 60', await tempDir(), 3_000);
  expect(result.timedOut).toBe(true);
  expect(Date.now() - started < 30_000).toBeTruthy();
  expect(result.output).toMatch(/started/);
});
