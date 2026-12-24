import { spawn } from 'node:child_process';
import { readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type TestContext, test, vi } from 'vitest';
import { must } from '../src/shared/exec.mts';
import { packageVersion } from '../src/shared/version.mts';
import { startWorker } from '../src/worker/serve.mts';
import { workerPaths } from '../src/shared/worker-paths.mts';
import { repository, writeConfig } from './helpers.mts';
import { tempDir } from './temp-dir.mts';
import { connect, fakeRuns } from './worker-harness.mts';

const CLI = fileURLToPath(new URL('../src/cli.mts', import.meta.url));

type FakeIssue = {
  number: number;
  title: string;
  body: string;
  url: string;
  labels: string[];
  state: string;
};

type FakeState = { issues: FakeIssue[]; labels: string[]; next: number };

type Control = {
  oldGh?: boolean;
  authFail?: boolean;
  permissionFail?: boolean;
  statusFail?: boolean;
  failLabelIssue?: number | null;
  holdThenFailLabelIssue?: number;
  failCreateBeforeTitles?: string[];
  failCreateAfterTitles?: string[];
};

const FAKE_GH = `#!/usr/bin/env node
const fs = require('node:fs');
const cp = require('node:child_process');
const statePath = process.env.FAKE_GH_STATE;
const controlPath = process.env.FAKE_GH_CONTROL;
const callsPath = process.env.FAKE_GH_CALLS;
const args = process.argv.slice(2);
fs.appendFileSync(callsPath, JSON.stringify(args) + '\\n');
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const control = JSON.parse(fs.readFileSync(controlPath, 'utf8'));
const save = () => fs.writeFileSync(statePath, JSON.stringify(state));
const fail = (text, code = 1) => {
  process.stderr.write(text + '\\n');
  process.exit(code);
};
const value = (name) => {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
};
const has = (name) => args.includes(name);
const applyJq = (text) => {
  const index = args.indexOf('--jq');
  if (index < 0) return text;
  const result = cp.spawnSync('jq', ['-r', args[index + 1]], { input: text, encoding: 'utf8' });
  if (result.status !== 0) fail(result.stderr.trim(), result.status || 1);
  return result.stdout.replace(/\\n$/, '');
};
const print = (text) => {
  const output = applyJq(text);
  if (output !== '') process.stdout.write(output + '\\n');
};
const withLabels = (issue) => ({ ...issue, labels: issue.labels.map((name) => ({ name })) });
const jsonIssue = (issue, fields) => {
  const all = { ...withLabels(issue), createdAt: '2026-01-01T00:00:00Z' };
  if (fields === undefined) return all;
  const wanted = fields.split(',');
  return Object.fromEntries(wanted.map((name) => [name, all[name]]));
};
const network = 'Post "https://api.github.com/graphql": unexpected EOF';
const auth = 'You are not logged into any GitHub hosts. Run gh auth login to authenticate.';
const permission = 'HTTP 403: Resource not accessible by integration (write access required)';
const issueNumber = (command) => {
  const start = args.indexOf(command) + 1;
  for (let index = start; index < args.length; index += 1) {
    if (!args[index].startsWith('-')) return Number(args[index]);
  }
  return undefined;
};
if (args[0] === '--version') {
  process.stdout.write(control.oldGh ? 'gh version 2.93.0 (2025-01-01)\\n' : 'gh version 2.94.0 (2025-01-01)\\n');
  process.exit(0);
}
if (args[0] === 'auth' && args[1] === 'status') {
  if (control.authFail) fail(auth);
  process.stdout.write('Logged in\\n');
  process.exit(0);
}
if (args[0] === 'issue' && args[1] === 'create' && has('--help')) {
  process.stdout.write('--title\\n--body-file\\n' + (control.oldGh ? '' : '--blocked-by\\n'));
  process.exit(0);
}
if (args[0] === 'issue' && args[1] === 'create') {
  if (control.authFail) fail(auth);
  if (control.permissionFail) fail(permission);
  const title = value('--title') || '';
  const bodyFile = value('--body-file');
  const body = bodyFile === '-' ? fs.readFileSync(0, 'utf8') : (bodyFile ? fs.readFileSync(bodyFile, 'utf8') : '');
  if (control.oldGh && has('--blocked-by')) fail('unknown flag: --blocked-by');
  if ((control.failCreateBeforeTitles || []).includes(title)) fail(network);
  const repo = value('--repo') || 'github.com/acme/tool';
  const parts = repo.split('/');
  const host = parts.length === 3 ? parts[0] : 'github.com';
  const owner = parts.at(-2);
  const name = parts.at(-1);
  const number = state.next;
  state.next += 1;
  const labels = [];
  const label = value('--label');
  if (label) labels.push(label);
  const issue = {
    number,
    title,
    body,
    url: 'https://' + host + '/' + owner + '/' + name + '/issues/' + number,
    labels,
    state: 'OPEN',
    status: '',
    blockedBy: (value('--blocked-by') || '').split(',').filter(Boolean),
  };
  state.issues.push(issue);
  save();
  if ((control.failCreateAfterTitles || []).includes(title)) fail(network);
  const fields = value('--json');
  if (fields !== undefined) process.stdout.write(JSON.stringify(jsonIssue(issue, fields)) + '\\n');
  else process.stdout.write(issue.url + '\\n');
  process.exit(0);
}
if (args[0] === 'issue' && args[1] === 'edit') {
  const number = issueNumber('edit');
  const issue = state.issues.find((item) => item.number === number);
  if (!issue) fail('Could not resolve to an Issue');
  if (control.failLabelIssue === number) fail(network);
  if (control.holdThenFailLabelIssue === number) {
    fs.writeFileSync(statePath + '.held', '');
    const pause = new Int32Array(new SharedArrayBuffer(4));
    while (!fs.existsSync(statePath + '.release')) Atomics.wait(pause, 0, 0, 20);
    fail(network);
  }
  const add = value('--add-label');
  if (add) {
    for (const label of add.split(',')) {
      if (!issue.labels.includes(label)) issue.labels.push(label);
    }
  }
  const remove = value('--remove-label');
  if (remove) {
    for (const label of remove.split(',')) {
      issue.labels = issue.labels.filter((name) => name !== label);
    }
  }
  save();
  process.stdout.write(issue.url + '\\n');
  process.exit(0);
}
if (args[0] === 'issue' && (args[1] === 'list' || args[1] === 'view')) {
  const fields = value('--json');
  const matches = (issue, search) => {
    if (!search) return true;
    const tokens = search.match(/"[^"]+"|\\S+/g) || [];
    return tokens.every((token) => {
      if (/^-?(sort|label|is|in|created|repo|state):/.test(token)) return true;
      const text = token.replace(/^"|"$/g, '').toLowerCase();
      return issue.title.toLowerCase().includes(text) || issue.body.toLowerCase().includes(text);
    });
  };
  if (args[1] === 'view') {
    const issue = state.issues.find((item) => item.number === issueNumber('view'));
    if (!issue) fail('Could not resolve to an Issue');
    print(JSON.stringify(jsonIssue(issue, fields)));
    process.exit(0);
  }
  const wantedState = value('--state') || 'open';
  const search = value('--search') || '';
  const issues = state.issues
    .filter((issue) => wantedState === 'all' || issue.state.toLowerCase() === wantedState.toLowerCase())
    .filter((issue) => matches(issue, search))
    .map((issue) => jsonIssue(issue, fields));
  print(JSON.stringify(issues));
  process.exit(0);
}
if (args[0] === 'label' && args[1] === 'list') {
  const search = value('--search');
  const labels = state.labels.filter((name) => !search || name.toLowerCase().includes(search.toLowerCase()));
  const fields = value('--json');
  if (fields !== undefined) print(JSON.stringify(labels.map((name) => ({ name }))));
  else process.stdout.write(labels.join('\\n') + (labels.length ? '\\n' : ''));
  process.exit(0);
}
if (args[0] === 'label' && args[1] === 'create') {
  const start = args.indexOf('create') + 1;
  let name;
  for (let index = start; index < args.length; index += 1) {
    if (args[index] === '--repo') {
      index += 1;
    } else if (!args[index].startsWith('-')) {
      name = args[index];
      break;
    }
  }
  if (!state.labels.includes(name)) state.labels.push(name);
  save();
  process.stdout.write((name || '') + '\\n');
  process.exit(0);
}
if (args[0] === 'repo' && args[1] === 'view') {
  print(JSON.stringify({ defaultBranchRef: { name: 'main' } }));
  process.exit(0);
}
if (args[0] === 'api') {
  if (control.authFail) fail(auth);
  if (control.permissionFail) fail(permission);
  let path = args.find((arg) => arg.startsWith('repos/')) || '';
  const methodIndex = args.indexOf('-X');
  const method = methodIndex >= 0 ? args[methodIndex + 1] : 'GET';
  const stripped = path.replace(/^repos\\//, '').split('?')[0];
  const parts = stripped.split('/');
  if (parts.length === 2) {
    print(JSON.stringify({ full_name: stripped }));
    process.exit(0);
  }
  if (parts[2] === 'issues' && parts[3] === undefined) {
    print(JSON.stringify(state.issues.map((issue) => withLabels(issue))));
    process.exit(0);
  }
  if (parts[2] === 'issues' && parts[3] !== undefined) {
    const number = Number(parts[3]);
    const issue = state.issues.find((item) => item.number === number);
    if (!issue) fail('HTTP 404: Not Found');
    if (method === 'PATCH') {
      if (control.statusFail) fail('HTTP 500: Internal Server Error');
      const statusIndex = args.indexOf('-f');
      const field = statusIndex >= 0 ? args[statusIndex + 1] : '';
      issue.status = field.replace(/^status=/, '');
      save();
      if (has('--silent')) process.exit(0);
      print(JSON.stringify(withLabels(issue)));
      process.exit(0);
    }
    print(JSON.stringify(withLabels(issue)));
    process.exit(0);
  }
  if (parts[2] === 'labels') {
    print(JSON.stringify(state.labels.map((name) => ({ name }))));
    process.exit(0);
  }
  fail('unexpected api call: ' + args.join(' '));
}
fail('unexpected gh call: ' + args.join(' '));
`;

async function fakeGh(t: TestContext) {
  const dir = await tempDir();
  const statePath = join(dir, 'state.json');
  const controlPath = join(dir, 'control.json');
  const callsPath = join(dir, 'calls.jsonl');
  const initial: FakeState = { issues: [], labels: [], next: 1 };
  await writeFile(statePath, JSON.stringify(initial));
  await writeFile(controlPath, JSON.stringify({}));
  await writeFile(callsPath, '');
  await writeFile(join(dir, 'gh'), FAKE_GH, { mode: 0o755 });
  process.env.FAKE_GH_STATE = statePath;
  process.env.FAKE_GH_CONTROL = controlPath;
  process.env.FAKE_GH_CALLS = callsPath;
  const originalPath = process.env.PATH;
  process.env.PATH = `${dir}:${originalPath}`;
  const releaseLabel = async () => writeFile(`${statePath}.release`, '');
  t.onTestFinished(async () => {
    await releaseLabel();
    process.env.PATH = originalPath;
    delete process.env.FAKE_GH_STATE;
    delete process.env.FAKE_GH_CONTROL;
    delete process.env.FAKE_GH_CALLS;
  });
  return {
    readState: async () => JSON.parse(await readFile(statePath, 'utf8')) as FakeState,
    setControl: async (control: Control) => writeFile(controlPath, JSON.stringify(control)),
    labelHeld: async () =>
      vi.waitFor(async () => readFile(`${statePath}.held`), { timeout: 30_000, interval: 20 }),
    releaseLabel,
    calls: async () =>
      (await readFile(callsPath, 'utf8'))
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[]),
  };
}

async function fakeWorker(t: TestContext, root: string) {
  const fake = fakeRuns();
  const { logPath: _logPath, ...paths } = workerPaths(root);
  const worker = (await startWorker({
    root,
    ...paths,
    version: await packageVersion(),
    runRepo: fake.runRepo,
  }))!;
  expect(worker).toBeTruthy();
  t.onTestFinished(async () => {
    await worker.close();
  });
  return fake;
}

function createIssueCommand(cwd: string, input: unknown) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [CLI, 'create-issue'], { cwd, env: process.env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('exit', (code) => resolve({ code, stdout, stderr }));
    child.stdin.end(JSON.stringify(input));
  });
}

async function enterpriseRepository(): Promise<string> {
  const root = await repository();
  await must('git', ['remote', 'add', 'origin', 'git@github.example.com:acme/tool.git'], {
    cwd: root,
  });
  return root;
}

async function githubRepository(): Promise<string> {
  const root = await repository();
  await must('git', ['remote', 'add', 'origin', 'git@github.com:acme/tool.git'], { cwd: root });
  return root;
}

const PLAN = {
  issues: [
    { title: 'First issue', body: 'Body of the first issue' },
    { title: 'Second issue', body: 'Body of the second issue', blockedBy: [12, 13] },
  ],
};

test('a user who creates a split through the CLI gets each issue with all its blockers, sets Todo on the selected host and starts one run after the split', async (t) => {
  const root = await enterpriseRepository();
  const gh = await fakeGh(t);
  const worker = await fakeWorker(t, root);
  const result = await createIssueCommand(root, PLAN);
  expect(result.code, result.stderr).toBe(0);
  const output = JSON.parse(result.stdout) as {
    issues: { url: string; progress: { created: boolean; status: string; labeled: boolean } }[];
    start: string;
  };
  expect(output.issues.map((issue) => issue.url)).toStrictEqual([
    'https://github.example.com/acme/tool/issues/1',
    'https://github.example.com/acme/tool/issues/2',
  ]);
  expect(output.issues.every((issue) => issue.progress.created)).toBe(true);
  expect(output.issues.every((issue) => issue.progress.status === 'Todo')).toBe(true);
  expect(output.issues.every((issue) => issue.progress.labeled)).toBe(true);
  const state = await gh.readState();
  expect(
    state.issues.map((issue) => ({
      number: issue.number,
      title: issue.title,
      labels: issue.labels,
      blockedBy: (issue as FakeIssue & { blockedBy?: string[] }).blockedBy,
    })),
  ).toStrictEqual([
    { number: 1, title: 'First issue', labels: ['status:todo'], blockedBy: [] },
    { number: 2, title: 'Second issue', labels: ['status:todo'], blockedBy: ['12', '13'] },
  ]);
  const calls = await gh.calls();
  const creates = calls.filter((call) => call[0] === 'issue' && call[1] === 'create');
  expect(creates).toHaveLength(2);
  expect(creates[0]).not.toContain('--blocked-by');
  expect(creates[1]?.[creates[1].indexOf('--blocked-by') + 1]).toBe('12,13');
  expect(creates.every((call) => !call.includes('--label'))).toBe(true);
  const statuses = calls.filter((call) => call[0] === 'api' && call.includes('PATCH'));
  expect(statuses).toStrictEqual([
    expect.arrayContaining([
      '--hostname',
      'github.example.com',
      '-X',
      'PATCH',
      'repos/acme/tool/issues/1',
      '-f',
      'status=Todo',
    ]),
    expect.arrayContaining([
      '--hostname',
      'github.example.com',
      '-X',
      'PATCH',
      'repos/acme/tool/issues/2',
      '-f',
      'status=Todo',
    ]),
  ]);
  expect(worker.calls).toHaveLength(1);
});

test('a user who creates issues with a ready label the gh CLI cannot link blockers for gets an upgrade error, no writes and no start', async (t) => {
  const root = await githubRepository();
  const gh = await fakeGh(t);
  await gh.setControl({ oldGh: true });
  const worker = await fakeWorker(t, root);
  const result = await createIssueCommand(root, PLAN);
  expect(result.code).toBe(1);
  expect(result.stderr).toMatch(/gh/i);
  expect(result.stderr).toMatch(/upgrade|2\.94/i);
  expect((await gh.readState()).issues).toStrictEqual([]);
  expect(worker.calls).toHaveLength(0);
});

test('a user whose Todo status update fails still gets the configured ready label and one start after the split', async (t) => {
  const root = await githubRepository();
  await writeConfig(root, { labels: { ready: 'ship' } });
  const gh = await fakeGh(t);
  await gh.setControl({ statusFail: true });
  const worker = await fakeWorker(t, root);
  const result = await createIssueCommand(root, PLAN);
  expect(result.code, result.stderr).toBe(0);
  const output = JSON.parse(result.stdout) as {
    issues: { progress: { status: string; labeled: boolean } }[];
    start: string;
  };
  expect(output.issues.every((issue) => issue.progress.status === 'failed')).toBe(true);
  expect(output.issues.every((issue) => issue.progress.labeled)).toBe(true);
  expect(output.start).toBeTruthy();
  const state = await gh.readState();
  expect(state.issues.map((issue) => issue.labels)).toStrictEqual([['ship'], ['ship']]);
  expect(worker.calls).toHaveLength(1);
});

test('a user who creates an issue with an empty ready label gets no label and one start', async (t) => {
  const root = await githubRepository();
  await writeConfig(root, { labels: { ready: '' } });
  const gh = await fakeGh(t);
  const worker = await fakeWorker(t, root);
  const result = await createIssueCommand(root, { issues: [PLAN.issues[0]!] });
  expect(result.code, result.stderr).toBe(0);
  const calls = await gh.calls();
  expect(calls.some((call) => call[0] === 'issue' && call[1] === 'edit')).toBe(false);
  expect((await gh.readState()).issues[0]?.labels).toStrictEqual([]);
  expect(worker.calls).toHaveLength(1);
});

test('a user whose ready label fails resumes the split with the same plan, labels the issue without creating it again and starts once', async (t) => {
  const root = await githubRepository();
  const gh = await fakeGh(t);
  await gh.setControl({ failLabelIssue: 2 });
  const worker = await fakeWorker(t, root);
  const first = await createIssueCommand(root, PLAN);
  expect(first.code).toBe(1);
  expect(worker.calls).toHaveLength(0);
  expect((await gh.readState()).issues).toHaveLength(2);
  await gh.setControl({});
  const resumed = await createIssueCommand(root, PLAN);
  expect(resumed.code, resumed.stderr).toBe(0);
  const output = JSON.parse(resumed.stdout) as { issues: { url: string }[] };
  expect(output.issues.map((issue) => issue.url)).toStrictEqual([
    'https://github.com/acme/tool/issues/1',
    'https://github.com/acme/tool/issues/2',
  ]);
  const state = await gh.readState();
  expect(state.issues).toHaveLength(2);
  expect(state.issues.map((issue) => issue.labels)).toStrictEqual([
    ['status:todo'],
    ['status:todo'],
  ]);
  const calls = await gh.calls();
  expect(calls.filter((call) => call[0] === 'issue' && call[1] === 'create')).toHaveLength(2);
  expect(worker.calls).toHaveLength(1);
});

const PLAN_A = { issues: [{ title: 'Issue of plan A', body: 'Body of plan A' }] };
const PLAN_B = { issues: [{ title: 'Issue of plan B', body: 'Body of plan B' }] };

function createdUrls(stdout: string): string[] {
  return (JSON.parse(stdout) as { issues: { url: string }[] }).issues.map((issue) => issue.url);
}

test('a user who completes plan B after plan A failed resumes plan A on its first issue without a duplicate, and a later run of plan A files a new issue', async (t) => {
  const root = await githubRepository();
  const gh = await fakeGh(t);
  await fakeWorker(t, root);
  await gh.setControl({ failLabelIssue: 1 });
  const failed = await createIssueCommand(root, PLAN_A);
  expect(failed.code, failed.stderr).toBe(1);
  await gh.setControl({});
  const other = await createIssueCommand(root, PLAN_B);
  expect(other.code, other.stderr).toBe(0);
  const resumed = await createIssueCommand(root, PLAN_A);
  expect(resumed.code, resumed.stderr).toBe(0);
  expect(createdUrls(resumed.stdout)).toStrictEqual(['https://github.com/acme/tool/issues/1']);
  expect((await gh.readState()).issues.map((issue) => issue.title)).toStrictEqual([
    'Issue of plan A',
    'Issue of plan B',
  ]);
  const again = await createIssueCommand(root, PLAN_A);
  expect(again.code, again.stderr).toBe(0);
  expect(createdUrls(again.stdout)).toStrictEqual(['https://github.com/acme/tool/issues/3']);
});

test('a user who completes plan B while plan A is still running resumes the failed plan A on its first issue without a duplicate', async (t) => {
  const root = await githubRepository();
  const gh = await fakeGh(t);
  await fakeWorker(t, root);
  await gh.setControl({ holdThenFailLabelIssue: 1 });
  const running = createIssueCommand(root, PLAN_A);
  await gh.labelHeld();
  const other = await createIssueCommand(root, PLAN_B);
  expect(other.code, other.stderr).toBe(0);
  await gh.releaseLabel();
  const failed = await running;
  expect(failed.code, failed.stderr).toBe(1);
  await gh.setControl({});
  const resumed = await createIssueCommand(root, PLAN_A);
  expect(resumed.code, resumed.stderr).toBe(0);
  expect(createdUrls(resumed.stdout)).toStrictEqual(['https://github.com/acme/tool/issues/1']);
  expect((await gh.readState()).issues.map((issue) => issue.title)).toStrictEqual([
    'Issue of plan A',
    'Issue of plan B',
  ]);
});

test('a user whose plan failed under an earlier version resumes it on its first issue without a duplicate, and a later run files a new issue', async (t) => {
  const root = await githubRepository();
  const gh = await fakeGh(t);
  await fakeWorker(t, root);
  await gh.setControl({ failLabelIssue: 1 });
  const failed = await createIssueCommand(root, PLAN_A);
  expect(failed.code, failed.stderr).toBe(1);
  const directory = join(root, '.next-issue');
  const saved = (await readdir(directory)).find((name) => name.startsWith('create-issue'))!;
  await rename(join(directory, saved), join(directory, 'create-issue.json'));
  await gh.setControl({});
  const resumed = await createIssueCommand(root, PLAN_A);
  expect(resumed.code, resumed.stderr).toBe(0);
  expect(createdUrls(resumed.stdout)).toStrictEqual(['https://github.com/acme/tool/issues/1']);
  const again = await createIssueCommand(root, PLAN_A);
  expect(again.code, again.stderr).toBe(0);
  expect(createdUrls(again.stdout)).toStrictEqual(['https://github.com/acme/tool/issues/2']);
});

test('a user whose issue create loses its response resumes without a duplicate, reconciles the uncertain write and starts once', async (t) => {
  const root = await githubRepository();
  const gh = await fakeGh(t);
  await gh.setControl({ failCreateAfterTitles: ['Second issue'] });
  const worker = await fakeWorker(t, root);
  const first = await createIssueCommand(root, PLAN);
  expect(first.code).toBe(1);
  expect(worker.calls).toHaveLength(0);
  expect((await gh.readState()).issues).toHaveLength(2);
  await gh.setControl({});
  const resumed = await createIssueCommand(root, PLAN);
  expect(resumed.code, resumed.stderr).toBe(0);
  const output = JSON.parse(resumed.stdout) as { issues: { url: string }[] };
  expect(output.issues.map((issue) => issue.url)).toStrictEqual([
    'https://github.com/acme/tool/issues/1',
    'https://github.com/acme/tool/issues/2',
  ]);
  const state = await gh.readState();
  expect(state.issues).toHaveLength(2);
  expect(state.issues.map((issue) => issue.labels)).toStrictEqual([
    ['status:todo'],
    ['status:todo'],
  ]);
  const calls = await gh.calls();
  expect(calls.filter((call) => call[0] === 'issue' && call[1] === 'create')).toHaveLength(2);
  expect(worker.calls).toHaveLength(1);
});

test('a user whose create-issue start joins a stopping run gets the issue urls, progress and start outcome in JSON, and the run still stops', async (t) => {
  const root = await githubRepository();
  const gh = await fakeGh(t);
  const worker = await fakeWorker(t, root);
  const client = await connect(t, workerPaths(root).socketPath);
  client.send({ type: 'start', root, args: [] });
  await client.next((value) => value.type === 'runs' && value.runs[root]?.status === 'running');
  client.send({ type: 'stop', root });
  await client.next((value) => value.type === 'stopping');
  const result = await createIssueCommand(root, { issues: [PLAN.issues[0]!] });
  expect(worker.controls().interrupts.afterIssue()).toBe(true);
  worker.finish();
  expect(result.code, result.stderr).toBe(0);
  const output = JSON.parse(result.stdout) as {
    issues: {
      title: string;
      number: number;
      url: string;
      progress: { created: boolean; status: string; labeled: boolean };
    }[];
    start: string;
  };
  expect(output.issues).toStrictEqual([
    {
      title: 'First issue',
      number: 1,
      url: 'https://github.com/acme/tool/issues/1',
      progress: { created: true, status: 'Todo', labeled: true },
    },
  ]);
  expect(output.start).toBe('the run is stopping');
  expect((await gh.readState()).issues).toHaveLength(1);
});

test('a user with a GitHub authentication failure sees recovery steps and no issue is written', async (t) => {
  const root = await githubRepository();
  const gh = await fakeGh(t);
  await gh.setControl({ authFail: true });
  const worker = await fakeWorker(t, root);
  const result = await createIssueCommand(root, { issues: [PLAN.issues[0]!] });
  expect(result.code).toBe(1);
  expect(result.stderr).toMatch(/gh auth login/);
  expect((await gh.readState()).issues).toStrictEqual([]);
  expect(worker.calls).toHaveLength(0);
});

test('a user with a GitHub permission failure sees recovery steps and no issue is written', async (t) => {
  const root = await githubRepository();
  const gh = await fakeGh(t);
  await gh.setControl({ permissionFail: true });
  const worker = await fakeWorker(t, root);
  const result = await createIssueCommand(root, { issues: [PLAN.issues[0]!] });
  expect(result.code).toBe(1);
  expect(result.stderr).toMatch(/permission|write access/i);
  expect(result.stderr).toMatch(/repository|collaborator|admin|maintainer/i);
  expect((await gh.readState()).issues).toStrictEqual([]);
  expect(worker.calls).toHaveLength(0);
});

test('a user who marks a new issue noFailingTest gets the no-failing-test label with the ready label before the worker starts', async (t) => {
  const root = await githubRepository();
  const gh = await fakeGh(t);
  const worker = await fakeWorker(t, root);
  const result = await createIssueCommand(root, {
    issues: [
      {
        title: 'Update the tests',
        body: 'The tests are the deliverable.',
        noFailingTest: true,
      },
    ],
  });
  expect(result.code, result.stderr).toBe(0);
  const state = await gh.readState();
  expect(state.issues).toHaveLength(1);
  expect([...state.issues[0]!.labels].sort()).toStrictEqual(['no-failing-test', 'status:todo']);
  expect(worker.calls).toHaveLength(1);
});

test('a user who sends a non-boolean noFailingTest gets an error and no issue is written', async (t) => {
  const root = await githubRepository();
  const gh = await fakeGh(t);
  const worker = await fakeWorker(t, root);
  const result = await createIssueCommand(root, {
    issues: [{ title: 'Update the tests', body: 'Body', noFailingTest: 'yes' }],
  });
  expect(result.code).toBe(1);
  expect(result.stderr).toMatch(/noFailingTest/);
  expect((await gh.readState()).issues).toStrictEqual([]);
  expect(worker.calls).toHaveLength(0);
});
