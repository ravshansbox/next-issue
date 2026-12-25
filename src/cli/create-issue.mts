import { createHash } from 'node:crypto';
import { mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { loadContextConfig } from '../shared/config.mts';
import { message, parseJson } from '../shared/errors.mts';
import { prettyJson, readTextIfPresent, replaceJson, sortKeys } from '../shared/files.mts';
import { gh, ghJson, ghOnce } from '../shared/gh.mts';
import { detectRepo, type Repo } from '../shared/git.mts';
import { currentRepo, setIssueStatus } from '../shared/github.mts';
import { ensureLabel, NO_FAILING_TEST_LABEL } from '../shared/labels.mts';
import { isRecord } from '../shared/records.mts';
import { stateDir } from '../shared/state.mts';
import { run, succeeded } from '../shared/exec.mts';
import { fieldRecord, onlyFields, readStdin } from './input.mts';
import { startInWorker } from './start.mts';

type PlanIssue = {
  title: string;
  body: string;
  blockedBy: number[];
  dependsOn: number[];
  noFailingTest: boolean;
};

type Plan = { issues: PlanIssue[] };

type StateIssue = PlanIssue & {
  number?: number;
  url?: string;
  created?: boolean;
  pendingCreate?: boolean;
  status?: 'Todo' | 'failed';
  labeled?: boolean;
  noFailingTestLabeled?: boolean;
};

type State = { issues: StateIssue[] };

type FoundIssue = { number: number; title: string; body: string | null; url: string };

function numberList(value: unknown, what: string, least: number): number[] {
  if (value === undefined) {
    return [];
  }
  if (!Array.isArray(value) || value.some((item) => !Number.isInteger(item) || item < least)) {
    throw new Error(`${what} must be a list of numbers of at least ${least}`);
  }
  return value as number[];
}

function parsePlan(raw: string): Plan {
  if (raw.trim() === '') {
    throw new Error(
      'create-issue takes one JSON object on standard input, such as {"issues":[...]}',
    );
  }
  const value = parseJson(
    raw,
    (error) => `create-issue input is not valid JSON: ${message(error)}`,
  );
  const input = fieldRecord(value, 'create-issue input');
  onlyFields(input, ['issues'], 'create-issue input');
  if (!Array.isArray(input.issues) || input.issues.length === 0) {
    throw new Error('create-issue input needs a non-empty issues list');
  }
  const issues = input.issues.map((item, index) => {
    const what = `issues[${index}]`;
    const record = fieldRecord(item, what);
    onlyFields(record, ['title', 'body', 'blockedBy', 'dependsOn', 'noFailingTest'], what);
    if (typeof record.title !== 'string' || record.title.trim() === '') {
      throw new Error(`${what}.title must be a non-empty string`);
    }
    if (typeof record.body !== 'string') {
      throw new Error(`${what}.body must be a string`);
    }
    if (record.noFailingTest !== undefined && typeof record.noFailingTest !== 'boolean') {
      throw new Error(`${what}.noFailingTest must be a boolean`);
    }
    const blockedBy = numberList(record.blockedBy, `${what}.blockedBy`, 1);
    const dependsOn = numberList(record.dependsOn, `${what}.dependsOn`, 0);
    for (const dependency of dependsOn) {
      if (dependency >= index) {
        throw new Error(`${what}.dependsOn must name an earlier issue of the split`);
      }
    }
    return {
      title: record.title,
      body: record.body,
      blockedBy,
      dependsOn,
      noFailingTest: record.noFailingTest === true,
    };
  });
  return { issues };
}

function sameNumbers(left: number[], right: number[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function samePlan(state: State, plan: Plan): boolean {
  return (
    state.issues.length === plan.issues.length &&
    state.issues.every((item, index) => {
      const wanted = plan.issues[index]!;
      return (
        item.title === wanted.title &&
        item.body === wanted.body &&
        sameNumbers(item.blockedBy, wanted.blockedBy) &&
        sameNumbers(item.dependsOn ?? [], wanted.dependsOn) &&
        (item.noFailingTest === true) === wanted.noFailingTest
      );
    })
  );
}

function statePath(root: string, plan: Plan): string {
  const digest = createHash('sha256').update(JSON.stringify(plan)).digest('hex');
  return join(stateDir(root), `create-issue-${digest}.json`);
}

function parseState(raw: string, path: string): State {
  const parsed = parseJson(raw, () => `the create-issue state ${path} is not valid JSON`);
  const value = fieldRecord(parsed, `the create-issue state ${path}`);
  if (!Array.isArray(value.issues) || !value.issues.every((item) => isRecord(item))) {
    throw new Error(`the create-issue state ${path} does not hold a valid state`);
  }
  return value as State;
}

async function adoptSharedState(root: string, plan: Plan): Promise<State | undefined> {
  const shared = join(stateDir(root), 'create-issue.json');
  const raw = await readTextIfPresent(shared);
  if (raw === undefined) {
    return undefined;
  }
  const saved = parseState(raw, shared);
  if (!samePlan(saved, plan)) {
    return undefined;
  }
  await rename(shared, statePath(root, plan));
  return saved;
}

async function readState(root: string, plan: Plan): Promise<State> {
  const path = statePath(root, plan);
  const raw = await readTextIfPresent(path);
  const saved = raw === undefined ? await adoptSharedState(root, plan) : parseState(raw, path);
  if (saved !== undefined) {
    return saved;
  }
  return {
    issues: plan.issues.map((issue) => ({
      ...issue,
      blockedBy: [...issue.blockedBy],
      dependsOn: [...issue.dependsOn],
    })),
  };
}

async function saveState(path: string, state: State): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await replaceJson(path, state);
}

async function checkBlockerSupport(root: string): Promise<void> {
  const result = await run('gh', ['--version'], { cwd: root });
  const match = /gh version (\d+)\.(\d+)/.exec(result.stdout + result.stderr);
  const major = match === null ? -1 : Number(match[1]);
  const minor = match === null ? -1 : Number(match[2]);
  if (!succeeded(result) || major < 2 || (major === 2 && minor < 94)) {
    throw new Error(
      'gh issue create does not support --blocked-by. Upgrade GitHub CLI to 2.94.0 or later, then try again.',
    );
  }
}

async function findCreated(
  repo: Repo,
  item: StateIssue,
  used: Set<number>,
): Promise<FoundIssue | undefined> {
  const search = `in:title ${JSON.stringify(item.title)}`;
  const issues = await ghJson<FoundIssue[]>(repo, [
    'issue',
    'list',
    '--state',
    'all',
    '--search',
    search,
    '--limit',
    '100',
    '--json',
    'number,title,body,url',
  ]);
  return issues.find(
    (issue) =>
      issue.title === item.title && (issue.body ?? '') === item.body && !used.has(issue.number),
  );
}

function blockersOf(state: State, index: number): number[] {
  const item = state.issues[index]!;
  const fromSplit = (item.dependsOn ?? []).map((dependency) => {
    const number = state.issues[dependency]?.number;
    if (number === undefined) {
      throw new Error(`issue ${index + 1} depends on an issue that has not been created`);
    }
    return number;
  });
  return [...new Set([...item.blockedBy, ...fromSplit])];
}

async function createOnGitHub(
  repo: Repo,
  title: string,
  body: string,
  blockers: number[],
): Promise<{ number: number; url: string }> {
  const args = ['issue', 'create', '--title', title, '--body-file', '-'];
  if (blockers.length > 0) {
    args.push('--blocked-by', blockers.join(','));
  }
  const url = await ghOnce(repo, args, body);
  const match = /\/(\d+)\/?$/.exec(url);
  if (match === null) {
    throw new Error(`gh issue create did not return an issue url: ${url}`);
  }
  return { number: Number(match[1]), url };
}

function withRecovery(error: unknown): Error {
  const text = message(error);
  if (/not logged into|gh auth login|authentication failed|bad credentials|HTTP 401/i.test(text)) {
    return new Error(
      `${text}\nRun \`gh auth login\` to sign in to GitHub, then try create-issue again.`,
    );
  }
  if (/HTTP 403|permission|write access|resource not accessible|forbidden/i.test(text)) {
    return new Error(
      `${text}\nCheck that your GitHub account has write access to the repository as a collaborator, maintainer or admin, then try create-issue again.`,
    );
  }
  return error instanceof Error ? error : new Error(text);
}

export async function createIssueText(root: string): Promise<string> {
  const plan = parsePlan(await readStdin());
  const config = await loadContextConfig(root);
  const repo = await currentRepo(await detectRepo(root, config.remote)).catch((error: unknown) => {
    throw withRecovery(error);
  });
  const ready = config.labels.ready;
  if (plan.issues.some((issue) => issue.blockedBy.length > 0 || issue.dependsOn.length > 0)) {
    await checkBlockerSupport(repo.root);
  }
  const path = statePath(root, plan);
  const state = await readState(root, plan);
  try {
    for (let index = 0; index < state.issues.length; index += 1) {
      const item = state.issues[index]!;
      const used = new Set(
        state.issues
          .map((other) => other.number)
          .filter((number): number is number => number !== undefined),
      );
      if (item.number === undefined && item.pendingCreate === true) {
        const found = await findCreated(repo, item, used);
        if (found !== undefined) {
          item.number = found.number;
          item.url = found.url;
          item.created = true;
          item.pendingCreate = false;
          await saveState(path, state);
        }
      }
      if (item.number === undefined) {
        const blockers = blockersOf(state, index);
        item.pendingCreate = true;
        await saveState(path, state);
        const created = await createOnGitHub(repo, item.title, item.body, blockers);
        item.number = created.number;
        item.url = created.url;
        item.created = true;
        item.pendingCreate = false;
        await saveState(path, state);
      }
      if (item.status !== 'Todo') {
        try {
          await setIssueStatus(repo, item.number, 'Todo');
          item.status = 'Todo';
        } catch {
          item.status = 'failed';
        }
        await saveState(path, state);
      }
      if (item.noFailingTest && item.noFailingTestLabeled !== true) {
        await ensureLabel(repo, NO_FAILING_TEST_LABEL);
        await gh(repo, [
          'issue',
          'edit',
          String(item.number),
          '--add-label',
          NO_FAILING_TEST_LABEL,
        ]);
        item.noFailingTestLabeled = true;
        await saveState(path, state);
      }
      if (ready === '') {
        if (item.labeled !== true) {
          item.labeled = true;
          await saveState(path, state);
        }
      } else if (item.labeled !== true) {
        await ensureLabel(repo, ready);
        await gh(repo, ['issue', 'edit', String(item.number), '--add-label', ready]);
        item.labeled = true;
        await saveState(path, state);
      }
    }
  } catch (error) {
    throw withRecovery(error);
  }
  let start: string;
  try {
    start = await startInWorker(root, []);
    await rm(path, { force: true });
  } catch (error) {
    start = message(error);
  }
  return prettyJson(
    sortKeys({
      issues: state.issues.map((item) => ({
        title: item.title,
        number: item.number,
        url: item.url,
        progress: {
          created: item.created === true,
          status: item.status ?? 'failed',
          labeled: item.labeled === true,
        },
      })),
      start,
    }),
  );
}
