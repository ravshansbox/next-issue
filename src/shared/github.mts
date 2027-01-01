import { must } from './exec.mts';
import { errorMatches, parseJson } from './errors.mts';
import {
  gh,
  ghApi,
  ghJson,
  ghOnce,
  hostname,
  type Named,
  names,
  repeatable,
  repoArg,
  slug,
  viewJson,
} from './gh.mts';
import type { Repo } from './git.mts';
import { lines } from './text.mts';

export type Issue = {
  number: number;
  title: string;
  body: string;
  createdAt: string;
  labels: string[];
  closed?: boolean;
};

export async function defaultBranch(repo: Repo): Promise<string> {
  const raw = await repeatable(repo, ['repo', 'view', repoArg(repo), '--json', 'defaultBranchRef']);
  return JSON.parse(raw).defaultBranchRef.name as string;
}

type RawIssue = {
  number: number;
  title: string;
  body: string | null;
  createdAt: string;
  labels: Named[];
};

const ISSUE_FIELDS = 'number,title,body,createdAt,labels';

function toIssue(item: RawIssue): Issue {
  return {
    number: item.number,
    title: item.title,
    body: item.body ?? '',
    createdAt: item.createdAt,
    labels: names(item.labels),
  };
}

function quoted(label: string): string {
  return `"${label.replace(/[\\"]/g, '\\$&')}"`;
}

function labelFilter(labels: string[], without: string[], every: string[]): string {
  const any = labels.length === 0 ? '' : ` label:${labels.map(quoted).join(',')}`;
  const all = every.map((label) => ` label:${quoted(label)}`).join('');
  return any + all + without.map((label) => ` -label:${quoted(label)}`).join('');
}

function blockedFilter(blocked: boolean | undefined): string {
  if (blocked === undefined) {
    return '';
  }
  return blocked ? ' is:blocked' : ' -is:blocked';
}

export type IssueSearchStart = { at: string; exclusive?: boolean };

export async function openIssues(
  repo: Repo,
  limit: number,
  labels: string[],
  without: string[] = [],
  every: string[] = [],
  blocked?: boolean,
  created?: IssueSearchStart,
): Promise<Issue[]> {
  const comparison = created?.exclusive ? '>' : '>=';
  const dateFilter = created === undefined ? '' : ` created:${comparison}${created.at}`;
  const parsed = await ghJson<RawIssue[]>(repo, [
    'issue',
    'list',
    '--state',
    'open',
    '--search',
    `sort:created-asc${labelFilter(labels, without, every)}${blockedFilter(blocked)}${dateFilter}`,
    '--limit',
    String(limit),
    '--json',
    ISSUE_FIELDS,
  ]);
  return parsed.map(toIssue);
}

export async function closedIssuesWith(repo: Repo, labels: string[]): Promise<number[]> {
  if (labels.length === 0) {
    return [];
  }
  const parsed = await ghJson<{ number: number }[]>(repo, [
    'issue',
    'list',
    '--state',
    'closed',
    '--search',
    labelFilter(labels, [], []).trim(),
    '--limit',
    '1000',
    '--json',
    'number',
  ]);
  return parsed.map((item) => item.number);
}

export async function viewIssue(repo: Repo, issue: number): Promise<Issue & { open: boolean }> {
  const parsed = await viewJson<RawIssue & { state: string }>(repo, issue, `${ISSUE_FIELDS},state`);
  return { ...toIssue(parsed), open: parsed.state === 'OPEN' };
}

export type Comment = {
  author: string;
  body: string;
  url?: string;
  createdAt?: string;
  updatedAt?: string;
};

export async function threadComments(repo: Repo, number: number): Promise<Comment[]> {
  const raw = await ghApi(
    repo,
    `issues/${number}/comments`,
    '.[] | [.user.login, .body, .html_url, .created_at, .updated_at] | @json',
    { paginate: true },
  );
  return lines(raw).map((line) => parseComment(line, number));
}

function parseComment(line: string, number: number): Comment {
  const [author, body, url, createdAt, updatedAt] = parseJson(
    line,
    () => `gh gave a comment of #${number} that is not valid JSON: ${line}`,
  ) as [string, string | null, string?, string?, string?];
  return {
    author,
    body: body ?? '',
    ...(typeof url === 'string' ? { url } : {}),
    ...(typeof createdAt === 'string' ? { createdAt } : {}),
    ...(typeof updatedAt === 'string' ? { updatedAt } : {}),
  };
}

export async function canWrite(repo: Repo, login: string): Promise<boolean> {
  try {
    const permission = await ghApi(repo, `collaborators/${login}/permission`, '.permission');
    return ['admin', 'write'].includes(permission);
  } catch (error) {
    if (errorMatches(error, /HTTP 404/)) {
      return false;
    }
    throw error;
  }
}

export type Editors = { body: string; title: string };

export type IssueText = { title: string; body: string; editors: Editors };

const EDITORS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      title
      body
      author { login }
      editor { login }
      lastEditedAt
      timelineItems(itemTypes: [RENAMED_TITLE_EVENT], last: 1) {
        nodes { ... on RenamedTitleEvent { actor { login } } }
      }
    }
  }
}`;

const GHOST = 'ghost';

const ISSUE_GONE = /Could not resolve to an Issue/;

export const NO_ISSUE = /Could not resolve to an issue or pull request/;

type Login = { login: string } | null;

function issueQuery(repo: Repo, issue: number, query: string, path = ''): Promise<string> {
  return repeatable(repo, [
    'api',
    'graphql',
    ...hostname(repo),
    '-f',
    `query=${query}`,
    '-f',
    `owner=${repo.owner}`,
    '-f',
    `name=${repo.name}`,
    '-F',
    `number=${issue}`,
    '--jq',
    `.data.repository.issue${path}`,
  ]);
}

async function editorsJson(repo: Repo, issue: number): Promise<string> {
  try {
    return await issueQuery(repo, issue, EDITORS_QUERY);
  } catch (error) {
    if (errorMatches(error, ISSUE_GONE)) {
      throw new Error(
        `Issue #${issue} was not found: it was deleted or moved to another repository.`,
      );
    }
    throw error;
  }
}

export async function issueEditors(repo: Repo, issue: number): Promise<IssueText> {
  const raw = await editorsJson(repo, issue);
  const parsed = parseJson(
    raw,
    () => `gh gave editors of #${issue} that are not valid JSON: ${raw}`,
  ) as {
    title: string;
    body: string;
    author: Login;
    editor: Login;
    lastEditedAt: string | null;
    timelineItems: { nodes: Array<{ actor: Login }> };
  };
  const author = parsed.author?.login ?? GHOST;
  const renamed = parsed.timelineItems.nodes[0];
  return {
    title: parsed.title,
    body: parsed.body,
    editors: {
      body: parsed.lastEditedAt === null ? author : (parsed.editor?.login ?? GHOST),
      title: renamed === undefined ? author : (renamed.actor?.login ?? GHOST),
    },
  };
}

const REPOSITORY_SLUG = '(.repository_url | split("/") | .[-2:] | join("/"))';

export async function openBlockers(repo: Repo, issue: number): Promise<string[]> {
  const raw = await ghApi(
    repo,
    `issues/${issue}/dependencies/blocked_by`,
    `.[] | select(.state == "open") | ${REPOSITORY_SLUG} + "#" + (.number | tostring)`,
    { paginate: true },
  );
  const prefix = `${slug(repo)}#`.toLowerCase();
  return lines(raw).map((ref) =>
    ref.toLowerCase().startsWith(prefix) ? ref.slice(prefix.length - 1) : ref,
  );
}

const BLOCKERS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      timelineItems(itemTypes: [BLOCKED_BY_ADDED_EVENT, BLOCKED_BY_REMOVED_EVENT], last: 100) {
        nodes {
          __typename
          ... on BlockedByAddedEvent { actor { login } blockingIssue { id state } }
          ... on BlockedByRemovedEvent { blockingIssue { id } }
        }
      }
    }
  }
}`;

type BlockEvent = {
  __typename: string;
  actor?: Login;
  blockingIssue: { id: string; state?: string } | null;
};

export async function blockLinkers(repo: Repo, issue: number): Promise<string[]> {
  const raw = await issueQuery(repo, issue, BLOCKERS_QUERY, '.timelineItems.nodes');
  const events = parseJson(
    raw,
    () => `gh gave blockers of #${issue} that are not valid JSON: ${raw}`,
  ) as BlockEvent[];
  const linked = new Map<string, string>();
  for (const { __typename, actor, blockingIssue } of events) {
    if (blockingIssue === null) {
      continue;
    }
    linked.delete(blockingIssue.id);
    if (__typename === 'BlockedByAddedEvent' && blockingIssue.state === 'OPEN') {
      linked.set(blockingIssue.id, actor?.login ?? GHOST);
    }
  }
  return [...new Set(linked.values())];
}

export async function repositorySlug(repo: Repo): Promise<string> {
  return repeatable(repo, ['api', ...hostname(repo), `repos/${slug(repo)}`, '--jq', '.full_name']);
}

export async function currentRepo(repo: Repo): Promise<Repo> {
  const [owner, name] = (await repositorySlug(repo)).trim().split('/') as [string, string];
  return { ...repo, owner, name };
}

export async function closeIssue(repo: Repo, issue: number): Promise<void> {
  await gh(repo, ['issue', 'close', String(issue), '--reason', 'completed']);
}

export type IssueStatus = 'Todo' | 'In progress' | 'In review';

export async function setIssueStatus(
  repo: Repo,
  issue: number,
  status: IssueStatus,
): Promise<void> {
  await repeatable(repo, [
    'api',
    ...hostname(repo),
    '-X',
    'PATCH',
    `repos/${slug(repo)}/issues/${issue}`,
    '-f',
    `status=${status}`,
    '--silent',
  ]);
}

export type CreatedIssue = { number: number; url: string };

type FoundIssue = CreatedIssue & { title: string; body: string | null };

export async function findIssue(
  repo: Repo,
  title: string,
  body: string,
  used: Set<number> = new Set(),
): Promise<CreatedIssue | undefined> {
  const search = `in:title ${JSON.stringify(title)}`;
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
    (issue) => issue.title === title && (issue.body ?? '') === body && !used.has(issue.number),
  );
}

export async function createIssue(
  repo: Repo,
  title: string,
  body: string,
  { blockers = [] }: { blockers?: number[] } = {},
): Promise<CreatedIssue> {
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

export async function commentOnIssue(repo: Repo, issue: number, body: string): Promise<void> {
  await ghOnce(repo, ['issue', 'comment', String(issue), '--body-file', '-'], body);
}

export async function editComment(repo: Repo, url: string, body: string): Promise<void> {
  const id = /#issuecomment-(\d+)$/.exec(url)?.[1];
  if (id === undefined) {
    throw new Error(`not an issue comment url: ${url}`);
  }
  const path = `repos/${slug(repo)}/issues/comments/${id}`;
  await must('gh', ['api', ...hostname(repo), '-X', 'PATCH', path, '-F', 'body=@-', '--silent'], {
    cwd: repo.root,
    input: body,
  });
}

export async function editIssueBody(repo: Repo, issue: number, body: string): Promise<void> {
  await ghOnce(repo, ['issue', 'edit', String(issue), '--body-file', '-'], body);
}
