import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { type Config, leftoverLabels } from '../shared/config.mts';
import { errorMatches, message } from '../shared/errors.mts';
import { unlessMissing } from '../shared/files.mts';
import { type Named, names, viewJson } from '../shared/gh.mts';
import {
  branchIssue,
  fetchBase,
  git,
  gitFetch,
  readRemote,
  isAncestor,
  isDirty,
  remoteDeleteFailure,
  type Repo,
  SHOW_UNTRACKED,
} from '../shared/git.mts';
import { closedIssuesWith, defaultBranch, NO_ISSUE } from '../shared/github.mts';
import { hasLabel, removeLabels } from '../shared/labels.mts';
import { going } from '../shared/protocol.mts';
import { dropState, readStateText, savedIssues, STATE_DIR } from '../shared/state.mts';
import { lines } from '../shared/text.mts';
import {
  type ListedWorktree,
  listWorktrees,
  removeWorktree,
  samePath,
  worktreePath,
} from '../shared/worktree.mts';
import { confirm } from './confirm.mts';
import { currentRun } from './current-run.mts';

type Report = (note: string) => Promise<void>;

type Leftover = {
  issue: number;
  text: string;
  remove: () => Promise<string | undefined>;
};

type Found = { leftovers: Leftover[]; kept: { issue: number; text: string }[] };

type Refs = { local: Map<string, string>; remote: Map<string, string> };

export async function clean(
  repo: Repo,
  config: Config,
  yes: boolean,
  report: Report,
): Promise<number> {
  const { remote } = config;
  const labels = leftoverLabels(config).filter((label) => label !== '');
  const refs = await readRefs(repo, remote);
  const worktrees = await listWorktrees(repo);
  const failures: string[] = [];
  let labelled: number[] = [];
  try {
    labelled = await closedIssuesWith(repo, labels);
  } catch (error) {
    failures.push(`cannot list the closed issues with status labels: ${message(error)}`);
  }
  const found = await closedIssues(repo, await candidates(repo, refs, worktrees, labelled), labels);
  failures.push(...found.failures);
  const closed = [...found.closed.keys()];
  const { leftovers, kept } = await findLeftovers(repo, remote, found.closed, refs, worktrees);
  for (const failure of failures) {
    await report(failure);
  }
  const code = failures.length === 0 ? 0 : 1;
  if (leftovers.length === 0 && kept.length === 0) {
    await report('no leftovers of closed issues: nothing to clean');
    return code;
  }
  for (const issue of closed) {
    const listed = [
      ...leftovers.filter((item) => item.issue === issue).map((item) => `  ${item.text}`),
      ...kept.filter((item) => item.issue === issue).map((item) => `  kept ${item.text}`),
    ];
    if (listed.length > 0) {
      await report([`#${issue}`, ...listed].join('\n'));
    }
  }
  if (leftovers.length === 0) {
    return code;
  }
  if (!yes) {
    if (process.stdin.isTTY !== true) {
      await report('nothing deleted: there is no terminal to ask in, use `clean --yes`');
      return 1;
    }
    if (!(await confirm('Delete everything listed?'))) {
      await report('nothing deleted');
      return code;
    }
  }
  return (await remove(repo, leftovers, report)) ? code : 1;
}

async function remove(repo: Repo, leftovers: Leftover[], report: Report): Promise<boolean> {
  let complete = true;
  for (const issue of new Set(leftovers.map((leftover) => leftover.issue))) {
    const busy = (await busyIssues(repo.root)).has(issue);
    const { closed, open, failures } = await closedIssues(repo, busy ? [] : [issue], []);
    for (const failure of failures) {
      complete = false;
      await report(failure);
    }
    let reason: string | undefined;
    if (busy) {
      reason = `a run is working on #${issue}`;
    } else if (failures.length > 0) {
      reason = `the state of #${issue} cannot be read`;
    } else if (open.has(issue)) {
      reason = `#${issue} is open`;
    } else if (!closed.has(issue)) {
      reason = `#${issue} no longer exists`;
    }
    for (const leftover of leftovers.filter((item) => item.issue === issue)) {
      if (reason !== undefined) {
        await report(`kept ${leftover.text}: ${reason}`);
        continue;
      }
      try {
        const kept = await leftover.remove();
        await report(
          kept === undefined ? `deleted ${leftover.text}` : `kept ${leftover.text}: ${kept}`,
        );
      } catch (error) {
        complete = false;
        await report(`kept ${leftover.text}: ${message(error)}`);
      }
    }
  }
  return complete;
}

async function busyIssues(root: string): Promise<Set<number>> {
  const progress = await currentRun(root, 'clean');
  return new Set(going(progress) ? progress!.issues.map((running) => running.issue) : []);
}

async function readRefs(repo: Repo, remote: string): Promise<Refs> {
  const local = lines(
    await git(repo.root, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads']),
  ).map((line) => line.split(' ') as [string, string]);
  const listed = lines(
    await readRemote(repo.root, ['ls-remote', '--refs', remote, 'refs/heads/*']),
  ).map((line) => line.split('\t').reverse() as [string, string]);
  const branches = (entries: [string, string][]) =>
    new Map(entries.map(([ref, sha]) => [ref.slice('refs/heads/'.length), sha]));
  return { local: branches(local), remote: branches(listed) };
}

async function worktreeIssue(repo: Repo, worktree: ListedWorktree): Promise<number | undefined> {
  const match = /next-issue-(\d+)$/.exec(worktree.path);
  if (worktree.main || match === null) {
    return undefined;
  }
  const issue = Number(match[1]);
  return (await samePath(worktree.path, worktreePath(repo, issue))) ? issue : undefined;
}

async function candidates(
  repo: Repo,
  refs: Refs,
  worktrees: ListedWorktree[],
  labelled: number[],
): Promise<number[]> {
  const found = [
    ...labelled,
    ...(await savedIssues(repo)),
    ...(await Promise.all(worktrees.map((worktree) => worktreeIssue(repo, worktree)))),
    ...[...refs.local.keys()].map(branchIssue),
    ...[...refs.remote.keys()].filter((name) => /^\d+$/.test(name)).map(Number),
  ];
  const busy = await busyIssues(repo.root);
  return [...new Set(found)]
    .filter((issue) => issue !== undefined && !busy.has(issue))
    .map(Number)
    .sort((first, second) => first - second);
}

async function closedIssues(
  repo: Repo,
  issues: number[],
  labels: string[],
): Promise<{ closed: Map<number, string[]>; open: Set<number>; failures: string[] }> {
  const closed = new Map<number, string[]>();
  const open = new Set<number>();
  const failures: string[] = [];
  for (const issue of issues) {
    try {
      const found = await viewJson<{ state: string; url?: string; labels?: Named[] }>(
        repo,
        issue,
        'state,url,labels',
      );
      if (found.state === 'OPEN') {
        open.add(issue);
      } else if (found.state === 'CLOSED' && found.url?.includes('/pull/') !== true) {
        closed.set(
          issue,
          names(found.labels ?? []).filter((label) => hasLabel(labels, label)),
        );
      }
    } catch (error) {
      if (!errorMatches(error, NO_ISSUE)) {
        failures.push(`cannot read the state of #${issue}: ${message(error)}`);
      }
    }
  }
  return { closed, open, failures };
}

async function findLeftovers(
  repo: Repo,
  remote: string,
  closed: Map<number, string[]>,
  refs: Refs,
  worktrees: ListedWorktree[],
): Promise<Found> {
  const found: Found = { leftovers: [], kept: [] };
  if (closed.size === 0) {
    return found;
  }
  const baseBranch = await defaultBranch(repo);
  const base = await fetchBase(repo.root, baseBranch, remote);
  const remoteBranches = [...closed.keys()].map(String).filter((name) => refs.remote.has(name));
  if (remoteBranches.length > 0) {
    await gitFetch(repo.root, [remote, ...remoteBranches.map((name) => `refs/heads/${name}`)]);
  }
  const notLanded = async (sha: string) =>
    (await isAncestor(repo.root, sha, base)) ? '' : ` (not landed ${sha.slice(0, 7)})`;
  const saved = await savedIssues(repo);
  for (const [issue, stale] of closed) {
    const add = (text: string, remove: Leftover['remove']) =>
      found.leftovers.push({ issue, text, remove });
    const keep = (text: string) => found.kept.push({ issue, text });
    if (saved.includes(issue)) {
      const listed = await readStateText(repo, issue);
      add(`state file ${STATE_DIR}/${issue}.json`, () => deleteState(repo, issue, listed));
    }
    let removable: ListedWorktree | undefined;
    for (const worktree of worktrees) {
      if ((await worktreeIssue(repo, worktree)) !== issue) {
        continue;
      }
      const name = `worktree ${relative(repo.root, worktreePath(repo, issue))}`;
      if (existsSync(worktree.path) && (await isDirty(worktree.path))) {
        keep(`${name}: it has uncommitted changes`);
        continue;
      }
      removable = worktree;
      const detached = worktree.branch === undefined ? await notLanded(worktree.head) : '';
      add(`${name}${detached}`, () => deleteWorktree(repo, worktree));
    }
    for (const [branch, sha] of refs.local) {
      if (branch === baseBranch || branchIssue(branch) !== issue) {
        continue;
      }
      const holder = (await holders(worktrees, branch)).find((worktree) => worktree !== removable);
      if (holder !== undefined) {
        keep(`local branch ${branch}: it is checked out in ${holder.path}`);
        continue;
      }
      add(`local branch ${branch}${await notLanded(sha)}`, () => deleteLocal(repo, branch, sha));
    }
    const sha = refs.remote.get(String(issue));
    if (sha !== undefined && String(issue) !== baseBranch) {
      add(`remote branch ${issue} on ${remote}${await notLanded(sha)}`, () =>
        deleteRemote(repo, remote, String(issue), sha),
      );
    }
    if (stale.length > 0) {
      add(`labels ${stale.join(', ')}`, async () => {
        await removeLabels(repo, issue, stale);
        return undefined;
      });
    }
  }
  return found;
}

async function holders(worktrees: ListedWorktree[], branch: string): Promise<ListedWorktree[]> {
  const held = await Promise.all(
    worktrees.map(
      async (worktree) =>
        worktree.branch === branch || (await unfinishedBranches(worktree)).includes(branch),
    ),
  );
  return worktrees.filter((_worktree, index) => held[index]);
}

async function unfinishedBranches(worktree: ListedWorktree): Promise<string[]> {
  if (worktree.branch !== undefined || !existsSync(worktree.path)) {
    return [];
  }
  const paths = lines(
    await git(worktree.path, [
      'rev-parse',
      '--git-path',
      'rebase-merge/head-name',
      '--git-path',
      'rebase-apply/head-name',
      '--git-path',
      'BISECT_START',
    ]),
  );
  const names = await Promise.all(
    paths.map((path) => unlessMissing(() => readFile(resolve(worktree.path, path), 'utf8'))),
  );
  return names.flatMap((name) => (name ? [name.trim().replace(/^refs\/heads\//, '')] : []));
}

async function deleteState(
  repo: Repo,
  issue: number,
  listed: string | undefined,
): Promise<string | undefined> {
  const current = await readStateText(repo, issue);
  if (current !== undefined && current !== listed) {
    return 'it changed after it was listed';
  }
  await dropState(repo, issue);
  return undefined;
}

async function deleteWorktree(repo: Repo, listed: ListedWorktree): Promise<string | undefined> {
  const current = (await listWorktrees(repo)).find((worktree) => worktree.path === listed.path);
  if (current?.head !== listed.head || current.branch !== listed.branch) {
    return 'it changed after it was listed';
  }
  if (!(await removeWorktree(repo, listed.path))) {
    await git(repo.root, [...SHOW_UNTRACKED, 'worktree', 'remove', listed.path]);
  }
  return undefined;
}

async function deleteLocal(repo: Repo, branch: string, sha: string): Promise<string | undefined> {
  const [holder] = await holders(await listWorktrees(repo), branch);
  if (holder !== undefined) {
    return `it is checked out in ${holder.path}`;
  }
  const ref = `refs/heads/${branch}`;
  if ((await git(repo.root, ['for-each-ref', '--format=%(objectname)', ref])) !== sha) {
    return 'it moved after it was listed';
  }
  await git(repo.root, ['branch', '-D', branch]);
  return undefined;
}

async function deleteRemote(
  repo: Repo,
  remote: string,
  branch: string,
  sha: string,
): Promise<string | undefined> {
  const failure = await remoteDeleteFailure(repo, remote, branch, sha);
  if (failure === undefined) {
    return undefined;
  }
  if ((await readRefs(repo, remote)).remote.get(branch) !== sha) {
    return 'it moved after it was listed';
  }
  throw new Error(failure);
}
