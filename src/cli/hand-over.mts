import { loadContextConfig } from '../shared/config.mts';
import { message, parseJson } from '../shared/errors.mts';
import { prettyJson, sortKeys } from '../shared/files.mts';
import { gh, ghJson, ghOnce, type Named } from '../shared/gh.mts';
import { detectRepo, type Repo } from '../shared/git.mts';
import { canWrite, threadComments, type Comment } from '../shared/github.mts';
import { isRecord } from '../shared/records.mts';
import { AGENT_PREFIX, agentHeading } from '../shared/text.mts';
import { startInWorker } from './start.mts';

const HAND_OVER = agentHeading('Hand-over', 'needs help');
const ACTIONS = ['list', 'read', 'retry', 'guidance', 'give-up'] as const;

type Action = (typeof ACTIONS)[number];

type Input =
  | { action: 'list' }
  | { action: 'read' | 'retry' | 'give-up'; issue: number }
  | { action: 'guidance'; issue: number; guidance: string };

async function readStdin(): Promise<string> {
  process.stdin.setEncoding('utf8');
  let raw = '';
  for await (const chunk of process.stdin) {
    raw += chunk;
  }
  return raw;
}

function fieldRecord(value: unknown, what: string): Record<string, unknown> {
  if (!isRecord(value) || Array.isArray(value)) {
    throw new Error(`${what} must be a JSON object`);
  }
  return value;
}

function onlyFields(value: Record<string, unknown>, allowed: string[], what: string): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new Error(`${what} has an unknown field: ${key}`);
    }
  }
}

function issueNumber(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new Error(`${what} must be a number of at least 1`);
  }
  return value;
}

function parseInput(raw: string): Input {
  if (raw.trim() === '') {
    throw new Error('hand-over takes one JSON object on standard input, such as {"action":"list"}');
  }
  const parsed = parseJson(raw, (error) => `hand-over input is not valid JSON: ${message(error)}`);
  const input = fieldRecord(parsed, 'hand-over input');
  const action = input.action;
  if (typeof action !== 'string' || !ACTIONS.includes(action as Action)) {
    throw new Error(`hand-over input action must be one of ${ACTIONS.join(', ')}`);
  }
  if (action === 'list') {
    onlyFields(input, ['action'], 'hand-over input');
    return { action };
  }
  const issue = issueNumber(input.issue, 'hand-over input issue');
  if (action === 'guidance') {
    onlyFields(input, ['action', 'issue', 'guidance'], 'hand-over input');
    if (typeof input.guidance !== 'string' || input.guidance.trim() === '') {
      throw new Error('hand-over input guidance must be a non-empty string');
    }
    if (input.guidance.trimStart().startsWith(AGENT_PREFIX)) {
      throw new Error(
        `guidance must not start with the harness heading "${AGENT_PREFIX}": a comment that starts with it never counts as an answer`,
      );
    }
    return { action, issue, guidance: input.guidance };
  }
  onlyFields(input, ['action', 'issue'], 'hand-over input');
  return { action: action as 'read' | 'retry' | 'give-up', issue };
}

function quoted(label: string): string {
  return `"${label.replace(/[\\"]/g, '\\$&')}"`;
}

type ListedIssue = { number: number; title: string; url: string; createdAt: string };

const SEARCH_CAP = 1_000;

async function listWaiting(repo: Repo, needsHuman: string, skip: string) {
  const issues = new Map<number, ListedIssue>();
  let created: { at: string; exclusive: boolean } | undefined;
  let limit = SEARCH_CAP;
  for (;;) {
    const comparison = created?.exclusive ? '>' : '>=';
    const dateFilter = created === undefined ? '' : ` created:${comparison}${created.at}`;
    const search = `sort:created-asc label:${quoted(needsHuman)} -label:${quoted(skip)}${dateFilter}`;
    const found = await ghJson<ListedIssue[]>(repo, [
      'issue',
      'list',
      '--state',
      'open',
      '--search',
      search,
      '--limit',
      String(limit),
      '--json',
      'number,title,url,createdAt',
    ]);
    for (const issue of found) {
      issues.set(issue.number, {
        number: issue.number,
        title: issue.title,
        url: issue.url,
        createdAt: issue.createdAt,
      });
    }
    const last = found.at(-1);
    if (last === undefined || found.length < limit) {
      break;
    }
    const sameTime = created?.at === last.createdAt;
    if (limit < SEARCH_CAP && (!created || sameTime)) {
      limit = Math.min(limit * 2, SEARCH_CAP);
    } else {
      created = { at: last.createdAt, exclusive: sameTime };
    }
  }
  return [...issues.values()].sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

async function trustedWriters(repo: Repo, comments: Comment[]): Promise<Set<string>> {
  const allowed = new Map<string, boolean>();
  for (const comment of comments) {
    const login = comment.author;
    if (typeof login !== 'string' || login === '') {
      throw new Error(
        'Could not establish write access for a comment author to read the hand-over: the author is missing',
      );
    }
    if (allowed.has(login)) {
      continue;
    }
    try {
      allowed.set(login, await canWrite(repo, login));
    } catch (error) {
      throw new Error(
        `Could not establish write access for @${login} to read the hand-over: ${message(error)}`,
      );
    }
  }
  return new Set([...allowed].filter(([, write]) => write).map(([login]) => login));
}

function commentOutput(comment: Comment) {
  return {
    author: comment.author,
    body: comment.body,
    createdAt: comment.createdAt,
  };
}

async function trustedThread(repo: Repo, issueNumberValue: number): Promise<Comment[]> {
  const comments = await threadComments(repo, issueNumberValue);
  const writers = await trustedWriters(repo, comments);
  return comments.filter((comment) => writers.has(comment.author));
}

async function readHandOver(repo: Repo, issueNumberValue: number) {
  const issue = await ghJson<{
    number: number;
    title: string;
    body: string | null;
    url: string;
  }>(repo, ['issue', 'view', String(issueNumberValue), '--json', 'number,title,body,url']);
  const trusted = await trustedThread(repo, issueNumberValue);
  let last = -1;
  for (let index = 0; index < trusted.length; index += 1) {
    if (trusted[index]!.body.startsWith(HAND_OVER)) {
      last = index;
    }
  }
  return {
    issue: {
      number: issue.number,
      title: issue.title,
      body: issue.body ?? '',
      url: issue.url,
    },
    handover: last === -1 ? null : commentOutput(trusted[last]!),
    replies:
      last === -1
        ? []
        : trusted
            .slice(last + 1)
            .filter((comment) => !comment.body.startsWith(AGENT_PREFIX))
            .map(commentOutput),
  };
}

async function editLabels(repo: Repo, issue: number, remove: string, add: string) {
  const args = ['issue', 'edit', String(issue), '--remove-label', remove];
  if (add !== '') {
    args.push('--add-label', add);
  }
  await gh(repo, args);
}

async function guidanceAlreadyPosted(repo: Repo, issue: number, guidance: string) {
  const comments = await trustedThread(repo, issue);
  let last = -1;
  for (let index = 0; index < comments.length; index += 1) {
    if (comments[index]!.body.startsWith(HAND_OVER)) {
      last = index;
    }
  }
  if (last === -1) {
    return false;
  }
  return comments.slice(last + 1).some((comment) => comment.body === guidance);
}

async function startOnce(root: string): Promise<string> {
  try {
    return await startInWorker(root, []);
  } catch (error) {
    return message(error);
  }
}

async function skipLabelName(repo: Repo, wanted: string): Promise<string> {
  const labels = await ghJson<Named[]>(repo, [
    'label',
    'list',
    '--limit',
    '1000',
    '--json',
    'name',
  ]);
  const existing = labels.find((label) => label.name.toLowerCase() === wanted.toLowerCase());
  if (existing !== undefined) {
    return existing.name;
  }
  try {
    await ghOnce(repo, ['label', 'create', wanted]);
  } catch (error) {
    throw new Error(`could not create the skip label "${wanted}": ${message(error)}`);
  }
  return wanted;
}

export async function handOverText(root: string): Promise<string> {
  const input = parseInput(await readStdin());
  const config = await loadContextConfig(root);
  const repo = await detectRepo(root, config.remote);
  if (input.action === 'list') {
    const issues = await listWaiting(repo, config.labels.needsHuman, config.labels.skip);
    return prettyJson(sortKeys({ issues }));
  }
  if (input.action === 'read') {
    return prettyJson(sortKeys(await readHandOver(repo, input.issue)));
  }
  if (input.action === 'retry') {
    await editLabels(repo, input.issue, config.labels.needsHuman, config.labels.ready);
    const start = await startOnce(root);
    return prettyJson(sortKeys({ action: input.action, issue: input.issue, start }));
  }
  if (input.action === 'guidance') {
    const existing = await guidanceAlreadyPosted(repo, input.issue, input.guidance);
    if (!existing) {
      try {
        await ghOnce(
          repo,
          ['issue', 'comment', String(input.issue), '--body-file', '-'],
          input.guidance,
        );
      } catch (error) {
        throw new Error(`failed to post the guidance comment: ${message(error)}`);
      }
    }
    try {
      await editLabels(repo, input.issue, config.labels.needsHuman, config.labels.ready);
    } catch (error) {
      throw new Error(
        `the guidance comment is on the issue, but the label update failed: ${message(error)}`,
      );
    }
    const start = await startOnce(root);
    return prettyJson(
      sortKeys({
        action: input.action,
        issue: input.issue,
        comment: existing ? 'existing' : 'posted',
        start,
      }),
    );
  }
  const skipName = await skipLabelName(repo, config.labels.skip);
  await editLabels(repo, input.issue, config.labels.needsHuman, skipName);
  return prettyJson(sortKeys({ action: input.action, issue: input.issue, skipLabel: skipName }));
}
