import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type TestContext } from 'vitest';
import { setCommandObserver } from '../src/shared/exec.mts';
import { setRetrySleep } from '../src/shared/gh.mts';
import {
  closeIssue,
  commentOnIssue,
  defaultBranch,
  canWrite,
  issueEditors,
  labeler,
  openBlockers,
  repositorySlug,
  openIssues,
  setIssueStatus,
  threadComments,
  viewIssue,
} from '../src/shared/github.mts';
import { setLabel } from '../src/shared/labels.mts';
import { fakeClock } from './fake-clock.mts';
import { installGh } from './fake-gh.mts';
import { tempDir } from './temp-dir.mts';

async function flakyGh(t: TestContext, failures: number, error: string): Promise<string> {
  const dir = await tempDir();
  const calls = join(dir, 'calls');
  await writeFile(calls, '');
  const script = `#!/bin/sh
echo "$1 $2" >> "${calls}"
case "$1 $2" in
  "api --hostname") echo '[{"name":"status:todo"}]' ;;
  "issue view") echo '{"labels":[]}' ;;
  "issue edit"|"issue comment")
    cat > /dev/null
    if [ "$(grep -c -- "$1 $2" "${calls}")" -le ${failures} ]; then echo '${error}' >&2; exit 1; fi ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;
  await installGh(t, dir, script);
  setRetrySleep(fakeClock().sleep);
  t.onTestFinished(async () => {
    await setRetrySleep();
  });
  return dir;
}

async function callsOf(dir: string, call: string): Promise<number> {
  const lines = (await readFile(join(dir, 'calls'), 'utf8')).split('\n');
  return lines.filter((line) => line === call).length;
}

const NETWORK_FAULT = 'Post "https://api.github.com/graphql": unexpected EOF';

test('the worker tries a label edit again and succeeds when the network fails once', async (t) => {
  const dir = await flakyGh(t, 1, NETWORK_FAULT);
  await setLabel({ owner: 'acme', name: 'flaky', root: dir }, 1, 'status:todo', []);
  expect(await callsOf(dir, 'issue edit')).toBe(2);
});

test('the worker tries a label edit again and succeeds when GitHub fails its GraphQL query once', async (t) => {
  const dir = await flakyGh(t, 1, 'GraphQL: Something went wrong while executing your query');
  await setLabel({ owner: 'acme', name: 'graphql', root: dir }, 1, 'status:todo', []);
  expect(await callsOf(dir, 'issue edit')).toBe(2);
});

test('the worker gives up a label edit after three tries when the network keeps failing', async (t) => {
  const dir = await flakyGh(t, 3, NETWORK_FAULT);
  await expect(
    setLabel({ owner: 'acme', name: 'down', root: dir }, 1, 'status:todo', []),
  ).rejects.toThrow(/unexpected EOF/);
  expect(await callsOf(dir, 'issue edit')).toBe(3);
});

test('the worker gives up a label edit after three tries when gh keeps reporting an error connecting to GitHub', async (t) => {
  const dir = await flakyGh(t, 3, 'error connecting to api.github.com');
  await expect(
    setLabel({ owner: 'acme', name: 'offline', root: dir }, 1, 'status:todo', []),
  ).rejects.toThrow(/error connecting to api\.github\.com/);
  expect(await callsOf(dir, 'issue edit')).toBe(3);
});

test('the worker fails a label edit at once when gh fails for a reason other than the network', async (t) => {
  const dir = await flakyGh(t, 1, 'HTTP 404: Not Found');
  await expect(
    setLabel({ owner: 'acme', name: 'missing', root: dir }, 1, 'status:todo', []),
  ).rejects.toThrow(/Not Found/);
  expect(await callsOf(dir, 'issue edit')).toBe(1);
});

test('the worker posts a comment once and fails when the network fails, so no comment is doubled', async (t) => {
  const dir = await flakyGh(t, 1, NETWORK_FAULT);
  await expect(
    commentOnIssue({ owner: 'acme', name: 'comment', root: dir }, 2, 'hi'),
  ).rejects.toThrow(/unexpected EOF/);
  expect(await callsOf(dir, 'issue comment')).toBe(1);
});

test('a user whose remote is on a GitHub Enterprise host sees every gh call name that host', async (t) => {
  const dir = await tempDir();
  const calls = join(dir, 'calls');
  await writeFile(calls, '');
  const script = `#!/bin/sh
echo "$*" >> "${calls}"
case "$1 $2" in
  "repo view") echo '{"defaultBranchRef":{"name":"trunk"}}' ;;
  "api --hostname") echo '{"id":1,"full_name":"acme/tool"}' ;;
  "issue close") ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;
  await installGh(t, dir, script);
  const repo = { host: 'github.example.com', owner: 'acme', name: 'tool', root: dir };
  expect(await defaultBranch(repo)).toBe('trunk');
  expect(await repositorySlug(repo)).toBe('acme/tool');
  await closeIssue(repo, 4);
  await setIssueStatus(repo, 4, 'In progress');
  expect((await readFile(calls, 'utf8')).trim().split('\n')).toStrictEqual([
    'repo view github.example.com/acme/tool --json defaultBranchRef',
    'api --hostname github.example.com repos/acme/tool --jq .full_name',
    'issue close 4 --reason completed --repo github.example.com/acme/tool',
    'api --hostname github.example.com -X PATCH repos/acme/tool/issues/4 -f status=In progress --silent',
  ]);
});

test('a user with an Enterprise GH_HOST reads the default branch and blockers from their GitHub.com remote', async (t) => {
  const dir = await tempDir();
  await installGh(
    t,
    dir,
    `#!/bin/sh
host="$GH_HOST"
case "$1 $2" in
  "repo view") case "$3" in github.com/*) host=github.com ;; esac ;;
  "api --hostname") host="$3" ;;
esac
[ "$host" = github.com ] || { echo "repository not found on $host" >&2; exit 1; }
case "$1" in
  repo) echo '{"defaultBranchRef":{"name":"main"}}' ;;
  api) echo '[{"number":8,"state":"open","repository_url":"https://api.github.com/repos/acme/tool"}]' ;;
  *) exit 1 ;;
esac
`,
  );
  const previousHost = process.env.GH_HOST;
  process.env.GH_HOST = 'github.example.com';
  t.onTestFinished(() => {
    if (previousHost === undefined) {
      delete process.env.GH_HOST;
    } else {
      process.env.GH_HOST = previousHost;
    }
  });
  const repo = { host: 'github.com', owner: 'acme', name: 'tool', root: dir };
  const results = await Promise.allSettled([defaultBranch(repo), openBlockers(repo, 4)]);
  expect(
    results.map((result) => (result.status === 'fulfilled' ? result.value : result.reason.message)),
  ).toStrictEqual(['main', ['#8']]);
});

test('the worker lists the open blockers of an issue and names those of another repository', async (t) => {
  const dir = await tempDir();
  const response = JSON.stringify([
    { number: 3, state: 'open', repository_url: 'https://api.github.com/repos/acme/tool' },
    { number: 4, state: 'closed', repository_url: 'https://api.github.com/repos/acme/tool' },
    { number: 9, state: 'open', repository_url: 'https://api.github.com/repos/acme/other' },
  ]);
  await writeFile(join(dir, 'response.json'), response);
  await writeFile(
    join(dir, 'issue.json'),
    JSON.stringify({ number: 7, repository_url: 'https://api.github.com/repos/acme/tool' }),
  );
  const script = `#!/bin/sh
case "$*" in
  "api --hostname github.com --paginate repos/acme/tool/issues/7/dependencies/blocked_by "*) cat "${join(dir, 'response.json')}" ;;
  "api --hostname github.com repos/acme/tool/issues/7 "*) cat "${join(dir, 'issue.json')}" ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;
  await installGh(t, dir, script);
  expect(await openBlockers({ owner: 'acme', name: 'tool', root: dir }, 7)).toStrictEqual([
    '#3',
    'acme/other#9',
  ]);
});

test('the worker names a blocker of the same repository #<n> when the remote url differs in case', async (t) => {
  const dir = await tempDir();
  const response = JSON.stringify([
    { number: 12, state: 'open', repository_url: 'https://api.github.com/repos/acme/tool' },
    { number: 9, state: 'open', repository_url: 'https://api.github.com/repos/acme/other' },
  ]);
  await writeFile(join(dir, 'response.json'), response);
  await writeFile(
    join(dir, 'issue.json'),
    JSON.stringify({ number: 7, repository_url: 'https://api.github.com/repos/acme/tool' }),
  );
  const script = `#!/bin/sh
case "$*" in
  "api --hostname github.com --paginate repos/Acme/Tool/issues/7/dependencies/blocked_by "*) cat "${join(dir, 'response.json')}" ;;
  "api --hostname github.com repos/Acme/Tool/issues/7 "*) cat "${join(dir, 'issue.json')}" ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;
  await installGh(t, dir, script);
  expect(await openBlockers({ owner: 'Acme', name: 'Tool', root: dir }, 7)).toStrictEqual([
    '#12',
    'acme/other#9',
  ]);
});

test('the worker names a blocker of the same repository #<n> when the remote url holds its old name', async (t) => {
  const dir = await tempDir();
  const response = JSON.stringify([
    { number: 12, state: 'open', repository_url: 'https://api.github.com/repos/acme/tool' },
    { number: 9, state: 'open', repository_url: 'https://api.github.com/repos/acme/other' },
  ]);
  await writeFile(join(dir, 'response.json'), response);
  await writeFile(
    join(dir, 'issue.json'),
    JSON.stringify({ number: 7, repository_url: 'https://api.github.com/repos/acme/tool' }),
  );
  const script = `#!/bin/sh
case "$*" in
  "api --hostname github.com --paginate repos/old/name/issues/7/dependencies/blocked_by "*) cat "${join(dir, 'response.json')}" ;;
  "api --hostname github.com repos/old/name/issues/7 "*) cat "${join(dir, 'issue.json')}" ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;
  await installGh(t, dir, script);
  expect(await openBlockers({ owner: 'old', name: 'name', root: dir }, 7)).toStrictEqual([
    '#12',
    'acme/other#9',
  ]);
});

test('a user with a ready issue newer than the issue limit gets it listed', async (t) => {
  const dir = await tempDir();
  const script = `#!/bin/sh
case "$*" in
  *'label:"status:todo","status:in-progress"'*)
    echo '[{"number":150,"title":"ready","body":"","createdAt":"2026-02-01T00:00:00Z","labels":[{"name":"status:todo"}]}]' ;;
  *) echo '[{"number":1,"title":"old","body":"","createdAt":"2026-01-01T00:00:00Z","labels":[]}]' ;;
esac
`;
  await installGh(t, dir, script);
  const repo = { owner: 'acme', name: 'many', root: dir };
  const issues = await openIssues(repo, 1, ['status:todo', 'status:in-progress']);
  expect(issues.map((issue) => issue.number)).toStrictEqual([150]);
});

test('a user who leaves labels out of the issue list gets only the issues without them', async (t) => {
  const dir = await tempDir();
  const script = `#!/bin/sh
case "$*" in
  *'label:"status:todo" -label:"status:needs-human" -label:"status:blocked"'*)
    echo '[{"number":150,"title":"ready","body":"","createdAt":"2026-02-01T00:00:00Z","labels":[{"name":"status:todo"}]}]' ;;
  *) echo '[{"number":1,"title":"given up","body":"","createdAt":"2026-01-01T00:00:00Z","labels":[]}]' ;;
esac
`;
  await installGh(t, dir, script);
  const repo = { owner: 'acme', name: 'held', root: dir };
  const issues = await openIssues(
    repo,
    1,
    ['status:todo'],
    ['status:needs-human', 'status:blocked'],
  );
  expect(issues.map((issue) => issue.number)).toStrictEqual([150]);
});

test('a user who asks for issues with every one of some labels gets only the issues with all of them', async (t) => {
  const dir = await tempDir();
  const script = `#!/bin/sh
case "$*" in
  *'label:"status:needs-human" label:"status:todo" -label:"status:blocked"'*)
    echo '[{"number":150,"title":"waiting","body":"","createdAt":"2026-02-01T00:00:00Z","labels":[{"name":"status:todo"}]}]' ;;
  *) echo '[{"number":1,"title":"not ready","body":"","createdAt":"2026-01-01T00:00:00Z","labels":[]}]' ;;
esac
`;
  await installGh(t, dir, script);
  const repo = { owner: 'acme', name: 'waiting', root: dir };
  const issues = await openIssues(
    repo,
    1,
    ['status:needs-human'],
    ['status:blocked'],
    ['status:todo'],
  );
  expect(issues.map((issue) => issue.number)).toStrictEqual([150]);
});

test('a user who asks for blocked or unblocked issues gets only those issues listed', async (t) => {
  const dir = await tempDir();
  const script = `#!/bin/sh
case "$*" in
  *'label:"status:todo" -is:blocked'*)
    echo '[{"number":150,"title":"free","body":"","createdAt":"2026-02-01T00:00:00Z","labels":[{"name":"status:todo"}]}]' ;;
  *'label:"status:todo" is:blocked'*)
    echo '[{"number":2,"title":"blocked","body":"","createdAt":"2026-01-02T00:00:00Z","labels":[{"name":"status:todo"}]}]' ;;
  *) echo '[{"number":1,"title":"any","body":"","createdAt":"2026-01-01T00:00:00Z","labels":[]}]' ;;
esac
`;
  await installGh(t, dir, script);
  const repo = { owner: 'acme', name: 'blocked', root: dir };
  const numbers = async (blocked: boolean) =>
    (await openIssues(repo, 1, ['status:todo'], [], [], blocked)).map((issue) => issue.number);
  expect({ unblocked: await numbers(false), blocked: await numbers(true) }).toStrictEqual({
    unblocked: [150],
    blocked: [2],
  });
});

test('a user whose ready label holds a double quote gets its issues listed', async (t) => {
  const dir = await tempDir();
  const script = `#!/bin/sh
case "$*" in
  *'label:"say \\"hi\\""'*)
    echo '[{"number":4,"title":"quoted","body":"","createdAt":"2026-02-01T00:00:00Z","labels":[{"name":"say \\"hi\\""}]}]' ;;
  *) echo '[]' ;;
esac
`;
  await installGh(t, dir, script);
  const repo = { owner: 'acme', name: 'quoted', root: dir };
  const issues = await openIssues(repo, 10, ['say "hi"']);
  expect(issues.map((issue) => issue.number)).toStrictEqual([4]);
});

async function fakeAnyGh(t: TestContext): Promise<string> {
  const dir = await tempDir();
  const script = `#!/bin/sh
case "$1 $2" in
  "repo view") echo '{"defaultBranchRef":{"name":"main"}}' ;;
  "issue view") echo '{"number":7,"title":"t","body":"","createdAt":"2026-01-01T00:00:00Z","labels":[],"state":"OPEN"}' ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;
  await installGh(t, dir, script);
  return dir;
}

test('the worker passes gh the repository and the issue number it acts on', async (t) => {
  const dir = await fakeAnyGh(t);
  const seen: string[][] = [];
  setCommandObserver((record) => seen.push(record.args));
  t.onTestFinished(async () => {
    await setCommandObserver(() => undefined);
  });
  const repo = { owner: 'acme', name: 'tool', root: dir };
  await defaultBranch(repo);
  await viewIssue(repo, 7);
  expect(seen).toStrictEqual([
    ['repo', 'view', 'github.com/acme/tool', '--json', 'defaultBranchRef'],
    [
      'issue',
      'view',
      '7',
      '--json',
      'number,title,body,createdAt,labels,state',
      '--repo',
      'github.com/acme/tool',
    ],
  ]);
});

async function fakeApiGh(t: TestContext, script: string): Promise<string> {
  const dir = await tempDir();
  await installGh(t, dir, `#!/bin/sh\n${script}\n`);
  return dir;
}

test('the worker reads the author, the body, the url and the time of each comment of an issue or pull request', async (t) => {
  const dir = await tempDir();
  await writeFile(
    join(dir, 'comments.json'),
    JSON.stringify([
      {
        id: 1,
        user: { login: 'owner' },
        body: 'line one\nline two',
        html_url: 'https://github.com/acme/tool/issues/42#issuecomment-1',
        created_at: '2026-01-01T00:00:00Z',
      },
      {
        id: 2,
        user: { login: 'bot' },
        body: null,
        html_url: 'https://github.com/acme/tool/issues/42#issuecomment-2',
        created_at: '2026-01-02T00:00:00Z',
      },
    ]),
  );
  await installGh(
    t,
    dir,
    `#!/bin/sh\n[ "$5" = "repos/acme/tool/issues/42/comments" ] || exit 1\ncat "${join(dir, 'comments.json')}"\n`,
  );
  const repo = { owner: 'acme', name: 'tool', root: dir };
  expect(await threadComments(repo, 42)).toStrictEqual([
    {
      author: 'owner',
      body: 'line one\nline two',
      url: 'https://github.com/acme/tool/issues/42#issuecomment-1',
      createdAt: '2026-01-01T00:00:00Z',
    },
    {
      author: 'bot',
      body: '',
      url: 'https://github.com/acme/tool/issues/42#issuecomment-2',
      createdAt: '2026-01-02T00:00:00Z',
    },
  ]);
});

test('the worker grants write access only to an admin or a writer', async (t) => {
  const dir = await fakeApiGh(
    t,
    `case "$4" in
  */admin/permission) echo '{"permission":"admin","role_name":"admin"}' ;;
  */writer/permission) echo '{"permission":"write","role_name":"write"}' ;;
  */reader/permission) echo '{"permission":"read","role_name":"read"}' ;;
  *) echo 'gh: Not Found (HTTP 404)' >&2; exit 1 ;;
esac`,
  );
  const repo = { owner: 'acme', name: 'tool', root: dir };
  expect(await canWrite(repo, 'admin')).toBe(true);
  expect(await canWrite(repo, 'writer')).toBe(true);
  expect(await canWrite(repo, 'reader')).toBe(false);
  expect(await canWrite(repo, 'ghost')).toBe(false);
});

test('the worker reads the title and body and names the author for a title and body never changed, the last editor and renamer otherwise, and ghost for a deleted account', async (t) => {
  const dir = await fakeApiGh(
    t,
    `case "$*" in
  *"number=1 "*) echo '{"data":{"repository":{"issue":{"title":"T","body":"B","author":{"login":"stranger"},"editor":null,"lastEditedAt":null,"timelineItems":{"nodes":[]}}}}}' ;;
  *"number=2 "*) echo '{"data":{"repository":{"issue":{"title":"T","body":"B","author":{"login":"stranger"},"editor":{"login":"owner"},"lastEditedAt":"2026-01-02T00:00:00Z","timelineItems":{"nodes":[{"actor":{"login":"admin"}}]}}}}}' ;;
  *"number=3 "*) echo '{"data":{"repository":{"issue":{"title":"T","body":"B","author":null,"editor":null,"lastEditedAt":"2026-01-02T00:00:00Z","timelineItems":{"nodes":[{"actor":null}]}}}}}' ;;
  *) exit 1 ;;
esac`,
  );
  const repo = { owner: 'acme', name: 'tool', root: dir };
  expect(await issueEditors(repo, 1)).toStrictEqual({
    title: 'T',
    body: 'B',
    editors: { body: 'stranger', title: 'stranger' },
  });
  expect(await issueEditors(repo, 2)).toStrictEqual({
    title: 'T',
    body: 'B',
    editors: { body: 'owner', title: 'admin' },
  });
  expect(await issueEditors(repo, 3)).toStrictEqual({
    title: 'T',
    body: 'B',
    editors: { body: 'ghost', title: 'ghost' },
  });
});

test('the worker fails the editors check with a reason that names the issue when GitHub no longer finds it', async (t) => {
  const dir = await fakeApiGh(
    t,
    `echo 'gh: Could not resolve to an Issue with the number of 4.' >&2; exit 1`,
  );
  const repo = { owner: 'acme', name: 'tool', root: dir };
  await expect(issueEditors(repo, 4)).rejects.toThrow(
    expect.objectContaining({
      message: 'Issue #4 was not found: it was deleted or moved to another repository.',
    }),
  );
});

test('the worker names the person who last added a label, ghost for a deleted account and nobody when it was never added', async (t) => {
  const dir = await tempDir();
  const events = [
    { event: 'labeled', label: { name: 'status:blocked' }, actor: { login: 'maintainer' } },
    { event: 'unlabeled', label: { name: 'status:blocked' }, actor: { login: 'maintainer' } },
    { event: 'labeled', label: { name: 'status:blocked' }, actor: { login: 'triager' } },
    { event: 'labeled', label: { name: 'bug' }, actor: { login: 'maintainer' } },
    { event: 'labeled', label: { name: 'gone' }, actor: null },
  ];
  await writeFile(join(dir, 'events.json'), JSON.stringify(events));
  const script = `#!/bin/sh
case "$*" in
  "api --hostname github.com --paginate repos/acme/tool/issues/7/events "*) cat "${join(dir, 'events.json')}" ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;
  await installGh(t, dir, script);
  const repo = { owner: 'acme', name: 'tool', root: dir };
  expect(await labeler(repo, 7, 'status:blocked')).toBe('triager');
  expect(await labeler(repo, 7, 'gone')).toBe('ghost');
  expect(await labeler(repo, 7, 'status:todo')).toBe(undefined);
});

test('the worker names the person who added a label whose repository name differs in case from the config', async (t) => {
  const dir = await tempDir();
  const events = [
    { event: 'labeled', label: { name: 'Status:Blocked' }, actor: { login: 'triager' } },
  ];
  await writeFile(join(dir, 'events.json'), JSON.stringify(events));
  const script = `#!/bin/sh
case "$*" in
  "api --hostname github.com --paginate repos/acme/tool/issues/7/events "*) cat "${join(dir, 'events.json')}" ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;
  await installGh(t, dir, script);
  const repo = { owner: 'acme', name: 'tool', root: dir };
  expect(await labeler(repo, 7, 'status:blocked')).toBe('triager');
});
