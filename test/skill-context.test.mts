import { spawn } from 'node:child_process';
import { readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { beforeEach, expect, type TestContext, test } from 'vitest';
import { fileURLToPath } from 'node:url';
import { must } from '../src/shared/exec.mts';
import { installGh } from './fake-gh.mts';
import { linkedWorktree, repository, writeConfig } from './helpers.mts';
import { tempDir } from './temp-dir.mts';

const CLI = fileURLToPath(new URL('../src/cli.mts', import.meta.url));
const DEFAULT_LABELS = {
  ready: 'status:todo',
  inProgress: 'status:in-progress',
  inReview: 'status:in-review',
  done: 'status:done',
  needsHuman: 'status:needs-human',
  skip: 'status:blocked',
  hunt: 'source:hunt',
};

const GH = `#!/bin/sh
case "$*" in
  *" repos/acme/old-name "*) echo '{"full_name":"acme/new-name"}' ;;
  *) exit 1 ;;
esac
`;

beforeEach(async (t) => {
  await installGh(t, await tempDir(), GH);
});

type Context = {
  root: string;
  remote: string;
  host: string;
  owner: string;
  name: string;
  labels: typeof DEFAULT_LABELS;
};

function contextCommand(
  cwd: string,
  input: string,
): Promise<{
  code: number | null;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, 'context'], { cwd });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.stdin.end(input);
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
  });
}

async function context(cwd: string, input = '{}'): Promise<Context> {
  const result = await contextCommand(cwd, input);
  expect(result.code, result.stderr).toBe(0);
  expect(result.stderr).toBe('');
  return JSON.parse(result.stdout) as Context;
}

async function fakeSsh(t: TestContext, bin: string, script: string): Promise<void> {
  await writeFile(join(bin, 'ssh'), script, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  t.onTestFinished(() => {
    process.env.PATH = path;
  });
}

test('a skill that resolves context in the main worktree gets the repository, host, remote, main root and default labels as JSON', async () => {
  const root = await repository();
  await must('git', ['remote', 'add', 'origin', 'git@github.com:acme/tool.git'], { cwd: root });
  const before = await readFile(join(root, '.next-issue/config.json'), 'utf8');
  expect(await context(root)).toStrictEqual({
    root,
    remote: 'origin',
    host: 'github.com',
    owner: 'acme',
    name: 'tool',
    labels: DEFAULT_LABELS,
  });
  expect(await readFile(join(root, '.next-issue/config.json'), 'utf8')).toBe(before);
  expect(await readdir(join(root, '.next-issue'))).toStrictEqual(['config.json']);
});

test('a skill that resolves context with the old name of a renamed repository in the remote URL gets its current name', async () => {
  const root = await repository();
  await must('git', ['remote', 'add', 'origin', 'git@github.com:acme/old-name.git'], { cwd: root });
  expect(await context(root)).toMatchObject({ owner: 'acme', name: 'new-name' });
});

test('a skill that resolves context in a linked worktree gets the main root and the configured remote and labels of the main worktree', async () => {
  const root = await repository();
  await must('git', ['remote', 'add', 'work', 'git@github.com:acme/tool.git'], { cwd: root });
  await writeConfig(root, {
    remote: 'work',
    labels: { ready: 'ship', done: 'shipped' },
  });
  const linked = await linkedWorktree(root);
  const expected: Context = {
    root,
    remote: 'work',
    host: 'github.com',
    owner: 'acme',
    name: 'tool',
    labels: { ...DEFAULT_LABELS, ready: 'ship', done: 'shipped' },
  };
  expect(await context(linked)).toStrictEqual(expected);
  expect(await context(root)).toStrictEqual(expected);
});

test('a skill that resolves context for an ssh alias gets the host of the alias', async (t) => {
  const root = await repository();
  await must('git', ['remote', 'add', 'work', 'git@github-work:acme/tool.git'], { cwd: root });
  await writeConfig(root, { remote: 'work' });
  const bin = await tempDir();
  await fakeSsh(
    t,
    bin,
    '#!/bin/sh\n[ "$1 $2 $3" = "-G -- github-work" ] || exit 1\necho "user git"\necho "hostname github.example.com"\n',
  );
  expect(await context(root)).toStrictEqual({
    root,
    remote: 'work',
    host: 'github.example.com',
    owner: 'acme',
    name: 'tool',
    labels: DEFAULT_LABELS,
  });
});

test.for(['git@github-Work:acme/tool.git', 'ssh://git@github-Work/acme/tool.git'])(
  'a user whose remote %s names an ssh alias with a capital letter gets the host that ssh resolves for that alias',
  async (url, t) => {
    const root = await repository();
    await must('git', ['remote', 'add', 'origin', url], { cwd: root });
    const bin = await tempDir();
    const sshConfig = join(bin, 'ssh_config');
    await writeFile(sshConfig, 'Host github-Work\n  HostName github.com\n  User git\n');
    const ssh = await must('sh', ['-c', 'command -v ssh']);
    await fakeSsh(t, bin, `#!/bin/sh\nexec "${ssh}" -F "${sshConfig}" "$@"\n`);
    expect(await context(root)).toMatchObject({ host: 'github.com', owner: 'acme', name: 'tool' });
  },
);

test.for([
  ['git@GitHub.com:acme/tool.git', 'github.com'],
  ['git@SSH.GitHub.com:acme/tool.git', 'github.com'],
  ['git@GitHub.Example.com:acme/tool.git', 'github.example.com'],
  ['ssh://git@GitHub.Example.com:2222/acme/tool.git', 'github.example.com'],
  ['https://GitHub.Example.com/acme/tool.git', 'github.example.com'],
] as const)(
  'a user whose remote %s has capital letters and no ssh alias gets the host %s',
  async ([url, host], t) => {
    const root = await repository();
    await must('git', ['remote', 'add', 'origin', url], { cwd: root });
    await fakeSsh(t, await tempDir(), '#!/bin/sh\nexit 1\n');
    expect(await context(root)).toMatchObject({ host });
  },
);

test('a skill that resolves context for an ssh alias to ssh.github.com gets github.com as the host', async (t) => {
  const root = await repository();
  await must('git', ['remote', 'add', 'work', 'git@gh-443:acme/tool.git'], { cwd: root });
  await writeConfig(root, { remote: 'work' });
  const bin = await tempDir();
  await fakeSsh(
    t,
    bin,
    '#!/bin/sh\n[ "$1 $2 $3" = "-G -- gh-443" ] || exit 1\necho "hostname ssh.github.com"\necho "port 443"\n',
  );
  expect(await context(root)).toMatchObject({ host: 'github.com' });
});

test('a skill that resolves context for an enterprise remote gets its host', async () => {
  const root = await repository();
  await must('git', ['remote', 'add', 'origin', 'https://github.example.com/acme/tool.git'], {
    cwd: root,
  });
  expect(await context(root)).toStrictEqual({
    root,
    remote: 'origin',
    host: 'github.example.com',
    owner: 'acme',
    name: 'tool',
    labels: DEFAULT_LABELS,
  });
});

test('a skill that resolves context without a config file gets the default remote and labels and creates no config', async () => {
  const root = await realpath(await tempDir());
  await must('git', ['init', '-q'], { cwd: root });
  await must('git', ['remote', 'add', 'origin', 'git@github.com:acme/tool.git'], { cwd: root });
  expect(await context(root)).toStrictEqual({
    root,
    remote: 'origin',
    host: 'github.com',
    owner: 'acme',
    name: 'tool',
    labels: DEFAULT_LABELS,
  });
  expect(await readdir(root)).toStrictEqual(['.git']);
});

test('a skill that resolves context with missing remote and label settings gets the defaults', async () => {
  const root = await repository();
  await must('git', ['remote', 'add', 'origin', 'git@github.com:acme/tool.git'], { cwd: root });
  expect(await context(root)).toStrictEqual({
    root,
    remote: 'origin',
    host: 'github.com',
    owner: 'acme',
    name: 'tool',
    labels: DEFAULT_LABELS,
  });
});

test('a skill that resolves context with an explicitly empty ready label gets the empty ready label and the other defaults', async () => {
  const root = await repository();
  await must('git', ['remote', 'add', 'origin', 'git@github.com:acme/tool.git'], { cwd: root });
  await writeConfig(root, { labels: { ready: '' } });
  expect((await context(root)).labels).toStrictEqual({ ...DEFAULT_LABELS, ready: '' });
});

test('a skill that sends invalid input to context gets an actionable error, exit code 1 and no writes', async () => {
  const root = await repository();
  await must('git', ['remote', 'add', 'origin', 'git@github.com:acme/tool.git'], { cwd: root });
  const before = await readFile(join(root, '.next-issue/config.json'), 'utf8');
  const entries = (await readdir(root)).sort();
  for (const input of ['{ oops', '[]', '']) {
    const result = await contextCommand(root, input);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/input/i);
  }
  expect(await readFile(join(root, '.next-issue/config.json'), 'utf8')).toBe(before);
  expect((await readdir(root)).sort()).toStrictEqual(entries);
});

test('a skill that resolves context outside a git repository gets an actionable error, exit code 1 and no writes', async () => {
  const root = await tempDir();
  const result = await contextCommand(root, '{}');
  expect(result.code).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toMatch(/not a git repository/i);
  expect(await readdir(root)).toStrictEqual([]);
});

test('a skill that resolves context with a missing remote gets an actionable error, exit code 1 and no writes', async () => {
  const root = await repository();
  const before = await readFile(join(root, '.next-issue/config.json'), 'utf8');
  const result = await contextCommand(root, '{}');
  expect(result.code).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toMatch(/remote/i);
  expect(result.stderr).toMatch(/origin/);
  expect(await readFile(join(root, '.next-issue/config.json'), 'utf8')).toBe(before);
  expect((await readdir(root)).sort()).toStrictEqual(['.git', '.next-issue']);
});

test('a skill that resolves context with an unparseable remote gets an actionable error, exit code 1 and no writes', async () => {
  const root = await repository();
  await must('git', ['remote', 'add', 'origin', 'acme/tool'], { cwd: root });
  const result = await contextCommand(root, '{}');
  expect(result.code).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toMatch(/Cannot parse the git remote URL: acme\/tool/);
  expect((await readdir(root)).sort()).toStrictEqual(['.git', '.next-issue']);
});
