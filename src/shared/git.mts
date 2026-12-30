import { existsSync } from 'node:fs';
import { copyFile, cp, lstat, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { evenWhenStopped } from './children.mts';
import { hasCode } from './errors.mts';
import { failedWith, must, run, succeeded } from './exec.mts';
import { retryNetwork } from './gh.mts';
import { oneAtATime } from './lock.mts';
import { lines } from './text.mts';

export type Repo = {
  host?: string;
  owner: string;
  name: string;
  root: string;
};

const REMOTE_PATTERNS = [
  /^(?:[^@/:]+@)?(?<host>[^@/:]+):(?<owner>[^/]+)\/(?<name>[^/]+?)(?:\.git)?\/?$/,
  /^ssh:\/\/(?:[^@/]+@)?(?<host>[^@/:]+)(?::\d+)?\/(?<owner>[^/]+)\/(?<name>[^/]+?)(?:\.git)?\/?$/,
  /^https?:\/\/(?:[^@/]+@)?(?<host>[^@/:]+)(?::\d+)?\/(?<owner>[^/]+)\/(?<name>[^/]+?)(?:\.git)?\/?$/,
];

const GITHUB_SSH_HOST = 'ssh.github.com';

export const GIT_NETWORK_FAULT =
  /could not resolve (host|proxy)|failed to connect to|couldn't connect to|connection (reset|refused|timed out|closed by)|closed by remote host|the remote end hung up unexpectedly|unexpected disconnect while reading sideband|operation timed out|network is (unreachable|down)|no route to host|unexpected EOF|SSL_ERROR_SYSCALL|TLS handshake timeout|empty reply from server|returned error: 50[0234]|transfer closed with outstanding read data|HTTP\/2 stream \d+ was not closed cleanly|broken pipe|early EOF/i;

function githubHost(host: string): string {
  const lower = host.toLowerCase();
  return lower === GITHUB_SSH_HOST ? 'github.com' : lower;
}

type Remote = { host: string; owner: string; name: string };

export function parseRemote(url: string): Remote {
  for (const pattern of REMOTE_PATTERNS) {
    const match = pattern.exec(url.trim());
    if (match?.groups) {
      return {
        host: match.groups.host!,
        owner: match.groups.owner!,
        name: match.groups.name!,
      };
    }
  }
  throw new Error(`Cannot parse the git remote URL: ${url}`);
}

async function sshHost(url: string, host: string): Promise<string> {
  const known = githubHost(host);
  if (known === 'github.com' || /^https?:/.test(url.trim())) {
    return known;
  }
  const result = await run('ssh', ['-G', '--', host]).catch(() => undefined);
  const resolved = /^hostname[^\S\r\n]+(\S+)$/m.exec(result?.stdout ?? '')?.[1];
  return result !== undefined && succeeded(result) && resolved !== undefined
    ? githubHost(resolved)
    : known;
}

export async function repoRoot(cwd: string): Promise<string> {
  const list = await git(cwd, ['worktree', 'list', '--porcelain']);
  const [first = ''] = list.split('\n');
  return first.slice('worktree '.length);
}

export async function detectRepo(cwd: string, remote: string): Promise<Repo> {
  const root = await repoRoot(cwd);
  const url = await git(cwd, ['remote', 'get-url', remote]);
  const { host, owner, name } = parseRemote(url);
  return { host: await sshHost(url, host), owner, name, root };
}

export function remoteRef(remote: string, branch: string): string {
  return `refs/remotes/${remote}/${branch}`;
}

export function branchName(issue: number): string {
  return String(issue);
}

export function branchIssue(branch: string): number | undefined {
  const match = /^(\d+)(?:-(?:dispute|detached|kept)-.+)?$/.exec(branch);
  return match === null ? undefined : Number(match[1]);
}

export const SHOW_UNTRACKED = ['-c', 'status.showUntrackedFiles=normal'];

export async function isDirty(cwd: string): Promise<boolean> {
  const status = await git(cwd, [...SHOW_UNTRACKED, 'status', '--porcelain']);
  return status.length > 0 || (await hasCaseRenames(cwd));
}

function foldCase(name: string): string {
  return name.normalize('NFC').toLowerCase();
}

async function caseRenamedPaths(cwd: string, runGit = git): Promise<string[]> {
  const entries = await runGit(cwd, ['ls-files', '--stage', '-z']);
  const paths = new Set<string>();
  const spellings = new Map<string, Set<string>>();
  for (const entry of entries.split('\0').filter(Boolean)) {
    const path = entry.slice(entry.indexOf('\t') + 1);
    const segments = path.split('/');
    for (let depth = 1; depth <= segments.length; depth += 1) {
      const prefix = segments.slice(0, depth).join('/');
      const folded = foldCase(prefix);
      spellings.set(folded, (spellings.get(folded) ?? new Set()).add(prefix));
    }
    if (!entry.startsWith('160000 ')) {
      paths.add(path);
    }
  }
  type Listing = { exact: Set<string>; folded: Set<string> };
  const listings = new Map<string, Promise<Listing>>();
  const list = (folder: string): Promise<Listing> => {
    const listing =
      listings.get(folder) ??
      readdir(join(cwd, folder))
        .catch((): string[] => [])
        .then((names) => ({
          exact: new Set(names.map((name) => name.normalize('NFC'))),
          folded: new Set(names.map(foldCase)),
        }));
    listings.set(folder, listing);
    return listing;
  };
  const isRenamed = async (path: string): Promise<boolean> => {
    const segments = path.split('/');
    for (const [depth, segment] of segments.entries()) {
      const names = await list(segments.slice(0, depth).join('/'));
      if (!names.exact.has(segment.normalize('NFC'))) {
        const prefix = segments.slice(0, depth + 1).join('/');
        return spellings.get(foldCase(prefix))?.size === 1 && names.folded.has(foldCase(segment));
      }
    }
    return false;
  };
  const renamed: string[] = [];
  for (const path of paths) {
    if (await isRenamed(path)) {
      renamed.push(path);
    }
  }
  return renamed;
}

export async function hasCaseRenames(cwd: string): Promise<boolean> {
  return (await caseRenamedPaths(cwd)).length > 0;
}

async function matchCase(cwd: string, paths: string[]): Promise<void> {
  for (const path of paths) {
    let folder = cwd;
    for (const segment of path.split('/')) {
      const names = await readdir(folder).catch((): string[] => []);
      const wanted = segment.normalize('NFC');
      if (!names.some((name) => name.normalize('NFC') === wanted)) {
        const actual = names.find((name) => foldCase(name) === foldCase(segment));
        if (actual !== undefined && existsSync(join(folder, segment))) {
          await rename(join(folder, actual), join(folder, segment));
        }
      }
      folder = join(folder, segment);
    }
  }
}

export async function matchIndexCase(cwd: string): Promise<void> {
  await matchCase(cwd, await caseRenamedPaths(cwd));
}

export async function keepingIndexCase<T>(cwd: string, write: () => Promise<T>): Promise<T> {
  const renamed = new Set(await caseRenamedPaths(cwd));
  try {
    return await write();
  } finally {
    await evenWhenStopped(async () => {
      const stale = (await caseRenamedPaths(cwd)).filter((path) => !renamed.has(path));
      await matchCase(cwd, stale);
    });
  }
}

export async function stageAll(cwd: string, excluded: string[], runGit = git): Promise<void> {
  const renamed = await caseRenamedPaths(cwd, runGit);
  if (renamed.length > 0) {
    const paths = renamed.map((path) => `:(literal,top)${path}`);
    await runGit(cwd, ['rm', '--cached', '--force', '--quiet', '--', ...paths]);
  }
  await runGit(cwd, ['add', '-A', '--', ...excluded]);
}

export async function diff(cwd: string, base: string, remote: string): Promise<string> {
  return git(cwd, [
    'diff',
    '--no-ext-diff',
    '--ignore-submodules=none',
    '--submodule=short',
    `${remoteRef(remote, base)}...HEAD`,
  ]);
}

export async function diffFiles(cwd: string, base: string, remote: string): Promise<string[]> {
  const output = await git(cwd, [
    'diff',
    '--name-only',
    '--no-renames',
    '-z',
    '--ignore-submodules=none',
    `${remoteRef(remote, base)}...HEAD`,
  ]);
  return output.split('\0').filter(Boolean);
}

async function gitRaw(cwd: string, args: string[]): Promise<string> {
  const result = await run('git', args, { cwd });
  const commandLine = `git ${args.join(' ')}`;
  if (result.timedOut) {
    throw new Error(`${commandLine} did not finish in time.`);
  }
  if (!succeeded(result)) {
    throw new Error(failedWith(commandLine, result));
  }
  return result.stdout;
}

export async function discardChanges(
  cwd: string,
  target: string,
  branch?: string,
  options?: { discardSubmoduleEdits: boolean; detach?: boolean },
): Promise<boolean> {
  if (options?.detach && (await currentBranch(cwd)) !== undefined) {
    await gitWithoutHooks(cwd, ['checkout', '--detach']);
  }
  const moved = branch !== undefined && (await currentBranch(cwd)) !== branch;
  const reset =
    moved ||
    (await isDirty(cwd)) ||
    (await succeeds(cwd, ['rev-parse', '--quiet', '--verify', 'MERGE_HEAD'])) ||
    (await revision(cwd)) !== target;
  if (moved) {
    await gitWithoutHooks(cwd, ['checkout', '--force', '-B', branch, target]);
  }
  if (reset) {
    await resetHard(cwd, target);
  }
  if (options?.discardSubmoduleEdits) {
    await resetCheckedOutSubmodules(cwd);
  }
  return reset;
}

export async function ignoredPaths(cwd: string, folded = false): Promise<string[]> {
  const output = await git(cwd, [
    'ls-files',
    '--others',
    '--ignored',
    '--exclude-standard',
    ...(folded ? ['--directory', '--no-empty-directory'] : []),
    '-z',
  ]);
  return output.split('\0').filter(Boolean);
}

export async function stagedPaths(cwd: string, runGit = git): Promise<Set<string>> {
  const output = await runGit(cwd, [
    'diff',
    '--cached',
    '--name-only',
    '-z',
    '--no-renames',
    '--ignore-submodules=none',
  ]);
  return new Set(output.split('\0'));
}

export async function stagedSubmodules(cwd: string, runGit = git): Promise<string[]> {
  const staged = await stagedPaths(cwd, runGit);
  return (await indexedSubmodules(cwd, runGit)).filter((path) => staged.has(path));
}

export async function indexedSubmodules(cwd: string, runGit = git): Promise<string[]> {
  const entries = await runGit(cwd, ['ls-files', '--stage', '-z']);
  return entries.split('\0').flatMap((entry) => {
    const separator = entry.indexOf('\t');
    if (separator === -1 || !/^160000 [0-9a-f]+ 0$/.test(entry.slice(0, separator))) {
      return [];
    }
    return [entry.slice(separator + 1)];
  });
}

export async function changedSubmodules(cwd: string, runGit = git): Promise<string[]> {
  const changes = await runGit(cwd, [
    'diff',
    '--raw',
    '-z',
    '--no-renames',
    '--ignore-submodules=dirty',
  ]);
  const fields = changes.split('\0');
  const paths: string[] = [];
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const path = fields[index + 1];
    if (path && fields[index]?.startsWith(':160000 160000 ')) {
      paths.push(path);
    }
  }
  return paths;
}

async function resetCheckedOutSubmodules(cwd: string): Promise<void> {
  for (const path of await indexedSubmodules(cwd)) {
    const submodule = join(cwd, path);
    if (existsSync(join(submodule, '.git'))) {
      await git(submodule, ['reset', '--hard', '--no-recurse-submodules', 'HEAD']);
      await resetCheckedOutSubmodules(submodule);
    }
  }
}

function literalPath(path: string): string {
  return `:(literal,top)${path}`;
}

function pathspecInput(paths: string[]): string {
  return paths.map((path) => `${literalPath(path)}\0`).join('');
}

export function excludePath(path: string): string {
  return `:(exclude,literal,top)${path}`;
}

async function untrackedNestedRepositories(cwd: string, runGit = git): Promise<string[]> {
  const untracked = await runGit(cwd, ['ls-files', '--others', '--exclude-standard', '-z']);
  return untracked
    .split('\0')
    .filter((path) => path.endsWith('/'))
    .map((path) => path.slice(0, -1));
}

export async function untrackedNestedRepositoryExclusions(
  cwd: string,
  runGit = git,
): Promise<string[]> {
  return (await untrackedNestedRepositories(cwd, runGit)).map(excludePath);
}

export type HeldCheckouts = { restore: () => Promise<void>; drop: () => Promise<void> };

async function isCopyable(path: string): Promise<boolean> {
  const stats = await lstat(path);
  return !stats.isSocket() && !stats.isFIFO();
}

export async function holdNestedCheckouts(cwd: string): Promise<HeldCheckouts> {
  const held = await untrackedNestedRepositories(cwd);
  const folder = await mkdtemp(join(tmpdir(), 'next-issue-checkouts-'));
  const copy = (from: string, to: string): Promise<void> =>
    cp(from, to, {
      recursive: true,
      verbatimSymlinks: true,
      preserveTimestamps: true,
      filter: isCopyable,
    });
  const remove = (path: string): Promise<void> => rm(path, { recursive: true, force: true });
  const drop = (): Promise<void> => remove(folder);
  try {
    for (const [index, path] of held.entries()) {
      await copy(join(cwd, path), join(folder, String(index)));
    }
  } catch (error) {
    await drop();
    throw error;
  }
  return {
    restore: async () => {
      for (const path of new Set([...(await untrackedNestedRepositories(cwd)), ...held])) {
        await remove(join(cwd, path));
      }
      for (const [index, path] of held.entries()) {
        await copy(join(folder, String(index)), join(cwd, path));
      }
    },
    drop,
  };
}

export async function stageEverything(cwd: string): Promise<void> {
  await stageAll(cwd, await untrackedNestedRepositoryExclusions(cwd));
}

const SNAPSHOT_IDENTITY = ['-c', 'user.name=next-issue', '-c', 'user.email=next-issue@localhost'];

type IndexGit = (cwd: string, args: string[], input?: string) => Promise<string>;

async function withIndexCopy<T>(cwd: string, use: (runGit: IndexGit) => Promise<T>): Promise<T> {
  const liveIndex = resolve(cwd, await git(cwd, ['rev-parse', '--git-path', 'index']));
  const folder = await mkdtemp(join(tmpdir(), 'next-issue-index-'));
  const index = join(folder, 'index');
  const runGit: IndexGit = (cwd, args, input) =>
    must('git', args, { cwd, input, env: { GIT_INDEX_FILE: index } });
  try {
    await copyFile(liveIndex, index).catch((error: unknown) => {
      if (!hasCode(error, 'ENOENT')) {
        throw error;
      }
    });
    return await use(runGit);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

async function snapshotTree(
  cwd: string,
  { submoduleMoves = true } = {},
): Promise<string | undefined> {
  if (!(await isDirty(cwd))) {
    return undefined;
  }
  return withIndexCopy(cwd, async (runGit) => {
    const excluded = [
      ...(await untrackedNestedRepositoryExclusions(cwd, runGit)),
      ...(await stagedSubmodules(cwd, runGit)).map(excludePath),
      ...(submoduleMoves ? [] : (await changedSubmodules(cwd, runGit)).map(excludePath)),
    ];
    await stageAll(cwd, excluded, runGit);
    return runGit(cwd, ['write-tree']);
  });
}

async function stagedTree(cwd: string): Promise<string> {
  return withIndexCopy(cwd, async (runGit) => {
    const conflicted = await runGit(cwd, ['diff', '--name-only', '--diff-filter=U', '-z']);
    const paths = conflicted.split('\0').filter(Boolean);
    if (paths.length > 0) {
      await runGit(
        cwd,
        ['reset', '-q', '--pathspec-from-file=-', '--pathspec-file-nul', 'HEAD'],
        pathspecInput(paths),
      );
    }
    return runGit(cwd, ['write-tree']);
  });
}

export async function saveEdits(cwd: string): Promise<string | undefined> {
  const tree = await snapshotTree(cwd, { submoduleMoves: false });
  if (tree === undefined) {
    return undefined;
  }
  const staged = await stagedTree(cwd);
  const head = await git(cwd, ['rev-parse', 'HEAD^{tree}']);
  if (tree === head && staged === head) {
    return undefined;
  }
  const record = (content: string, message: string, ...parents: string[]) =>
    git(cwd, [
      ...SNAPSHOT_IDENTITY,
      'commit-tree',
      content,
      ...parents.flatMap((parent) => ['-p', parent]),
      '-m',
      message,
    ]);
  const index = await record(staged, 'next-issue: staged edits', 'HEAD');
  return record(tree, 'next-issue: edits', 'HEAD', index);
}

export async function worktreeTree(cwd: string): Promise<string> {
  return (await snapshotTree(cwd)) ?? git(cwd, ['rev-parse', 'HEAD^{tree}']);
}

export async function restoreEdits(cwd: string, snapshot: string): Promise<void> {
  const parent = await git(cwd, ['rev-parse', `${snapshot}^`]);
  for (const filter of ['D', 'd']) {
    const paths = await changedPaths(cwd, parent, snapshot, filter);
    if (paths.length > 0) {
      await restorePaths(cwd, snapshot, '--worktree', paths);
    }
    if (filter === 'd') {
      await matchCase(cwd, paths);
    }
  }
  const staged = await changedPaths(cwd, parent, `${snapshot}^2`);
  if (staged.length > 0) {
    await restorePaths(cwd, `${snapshot}^2`, '--staged', staged);
  }
}

async function changedPaths(
  cwd: string,
  from: string,
  to: string,
  filter?: string,
): Promise<string[]> {
  const output = await gitRaw(cwd, [
    'diff',
    '--name-only',
    '--no-renames',
    '--ignore-submodules=none',
    ...(filter === undefined ? [] : [`--diff-filter=${filter}`]),
    '-z',
    from,
    to,
  ]);
  return output.split('\0').filter(Boolean);
}

async function restorePaths(
  cwd: string,
  source: string,
  target: '--worktree' | '--staged',
  paths: string[],
): Promise<void> {
  await must(
    'git',
    ['restore', '--source', source, target, '--pathspec-from-file=-', '--pathspec-file-nul'],
    { cwd, input: pathspecInput(paths) },
  );
}

export async function resetHard(cwd: string, target: string): Promise<void> {
  await git(cwd, ['reset', '--hard', target]);
  await dropIntentToAdd(cwd, target);
  await git(cwd, ['clean', '-fd']);
  await matchIndexCase(cwd);
}

async function dropIntentToAdd(cwd: string, target: string): Promise<void> {
  const added = await gitRaw(cwd, [
    'diff',
    '--name-only',
    '--diff-filter=A',
    '--ignore-submodules=none',
    '-z',
  ]);
  const paths = added.split('\0').filter(Boolean);
  if (paths.length > 0) {
    await git(cwd, ['update-index', '--force-remove', '--', ...paths]);
    await git(cwd, ['reset', '--hard', target]);
  }
}

export async function resetKeepingEdits(cwd: string, target: string): Promise<void> {
  await git(cwd, ['reset', '--mixed', target]);
}

export async function mergeCommits(
  cwd: string,
  ours: string,
  theirs: string,
  message: string,
): Promise<string | undefined> {
  const merged = await run('git', ['merge-tree', '--write-tree', ours, theirs], { cwd });
  if (!succeeded(merged)) {
    return undefined;
  }
  const tree = merged.stdout.split('\n')[0]!;
  return git(cwd, ['commit-tree', tree, '-p', ours, '-p', theirs, '-m', message]);
}

export async function revertInMerge(
  cwd: string,
  merged: string,
  commit: string,
  theirs: string,
  message: string,
): Promise<string> {
  const onCommit = (tree: string) => git(cwd, ['commit-tree', tree, '-p', commit, '-m', message]);
  const reverted = await run(
    'git',
    [
      'merge-tree',
      '--write-tree',
      '--name-only',
      '--no-messages',
      '-z',
      await onCommit(`${merged}^{tree}`),
      await onCommit(`${commit}^^{tree}`),
    ],
    { cwd },
  );
  const [written, ...conflicted] = reverted.stdout.split('\0').filter(Boolean);
  let tree = written!;
  if (conflicted.length > 0) {
    const forkedAt = await git(cwd, ['merge-base', `${commit}^`, theirs]);
    const changed = await gitRaw(cwd, [
      'diff',
      '--name-only',
      '--no-renames',
      '-z',
      forkedAt,
      theirs,
    ]);
    const changedByTheirs = new Set(changed.split('\0'));
    await git(cwd, ['read-tree', tree]);
    for (const path of conflicted) {
      const source = changedByTheirs.has(path) ? merged : `${commit}^`;
      await git(cwd, ['reset', '--quiet', source, '--', `:(literal,top)${path}`]);
    }
    tree = await git(cwd, ['write-tree']);
  }
  return git(cwd, ['commit-tree', tree, '-p', `${commit}^`, '-p', theirs, '-m', message]);
}

export async function uncommit(
  cwd: string,
  commit: string,
  base?: string,
  remote?: string,
): Promise<void> {
  const target =
    base !== undefined && remote !== undefined
      ? await git(cwd, ['merge-base', commit, remoteRef(remote, base)])
      : await git(cwd, ['rev-parse', `${commit}^`]);
  const branch = await currentBranch(cwd);
  const head = await revision(cwd);
  await git(cwd, ['update-ref', '--no-deref', 'HEAD', head]);
  if (branch !== undefined) {
    await git(cwd, ['update-ref', `refs/heads/${branch}`, commit]);
  }
  await git(cwd, ['reset', '--mixed', '-N', target]);
}

export async function setAside(
  cwd: string,
  target: string,
  aside: string,
  branch: string,
): Promise<void> {
  await git(cwd, ['branch', aside]);
  await discardChanges(cwd, target, branch);
}

export async function disputeBranches(repo: Repo, branch: string): Promise<string[]> {
  const list = await git(repo.root, [
    'for-each-ref',
    '--format=%(refname:short)',
    `refs/heads/${branch}-dispute-*`,
  ]);
  return lines(list);
}

export async function issueBranches(
  repo: Repo,
  branch: string,
): Promise<{ name: string; sha: string }[]> {
  const list = await git(repo.root, [
    'for-each-ref',
    '--format=%(refname:lstrip=2) %(objectname)',
    `refs/heads/${branch}`,
    ...['dispute', 'detached', 'kept'].map((kind) => `refs/heads/${branch}-${kind}-*`),
  ]);
  return lines(list)
    .map((line) => {
      const [name, sha] = line.split(' ') as [string, string];
      return { name, sha };
    })
    .filter(({ name }) => !name.includes('/'));
}

export async function remoteBranchHead(
  repo: Repo,
  remote: string,
  branch: string,
): Promise<string> {
  const ref = `refs/heads/${branch}`;
  const listed = await readRemote(repo.root, ['ls-remote', '--refs', remote, ref]);
  const line = lines(listed).find((entry) => entry.endsWith(`\t${ref}`));
  return line?.split('\t')[0] ?? '';
}

export async function fetchBase(cwd: string, base: string, remote: string): Promise<string> {
  const upstream = remoteRef(remote, base);
  const shallow = (await git(cwd, ['rev-parse', '--is-shallow-repository'])).trim() === 'true';
  await gitFetch(cwd, [
    ...(shallow ? ['--unshallow'] : []),
    remote,
    `+refs/heads/${base}:${upstream}`,
  ]);
  return upstream;
}

export function oneFetchAtATime<T>(work: () => Promise<T>): Promise<T> {
  return oneAtATime('git fetch', work);
}

export function gitFetch(cwd: string, args: string[]): Promise<string> {
  return oneFetchAtATime(() => readRemote(cwd, ['fetch', ...args]));
}

export function readRemote(
  cwd: string,
  args: ['fetch' | 'ls-remote', ...string[]],
): Promise<string> {
  return retryNetwork(GIT_NETWORK_FAULT, () => git(cwd, args));
}

export async function latestSubject(
  cwd: string,
  base: string,
  remote: string,
  head = 'HEAD',
  exclude?: string,
): Promise<string | undefined> {
  const output = await git(cwd, [
    'log',
    '--no-merges',
    '--format=%H%x00%s',
    `${remoteRef(remote, base)}..${head}`,
  ]);
  for (const line of output.split('\n')) {
    const [sha, subject] = line.split('\0');
    if (sha !== undefined && sha !== '' && sha !== exclude && subject !== undefined) {
      return subject;
    }
  }
  return undefined;
}

export async function revision(cwd: string): Promise<string> {
  return git(cwd, ['rev-parse', 'HEAD']);
}

export async function currentBranch(cwd: string): Promise<string | undefined> {
  const result = await run('git', ['symbolic-ref', '--quiet', 'HEAD'], { cwd });
  return succeeded(result) ? result.stdout.trim().replace(/^refs\/heads\//, '') : undefined;
}

export async function isAncestor(
  cwd: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  return succeeds(cwd, ['merge-base', '--is-ancestor', ancestor, descendant]);
}

export async function isLanded(cwd: string, base: string, remote: string): Promise<boolean> {
  return isAncestor(cwd, 'HEAD', remoteRef(remote, base));
}

async function strictAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
  const args = ['merge-base', '--is-ancestor', ancestor, descendant];
  const result = await run('git', args, { cwd, question: true });
  const commandLine = `git ${args.join(' ')}`;
  if (result.timedOut) {
    throw new Error(`${commandLine} did not finish in time.`);
  }
  if (result.killed) {
    throw new Error(`${commandLine} was killed: ${result.stderr.trim()}`);
  }
  if (result.code > 1) {
    throw new Error(failedWith(commandLine, result));
  }
  return succeeded(result);
}

export async function isOnBase(
  cwd: string,
  base: string,
  remote: string,
  sha: string,
): Promise<boolean> {
  return strictAncestor(cwd, sha, await fetchBase(cwd, base, remote));
}

export type BaseAncestry =
  | { relation: 'same' }
  | { relation: 'newer'; head: string }
  | { relation: 'gone' };

export async function newerBaseHead(
  cwd: string,
  base: string,
  remote: string,
  sha: string,
): Promise<BaseAncestry> {
  const head = await git(cwd, ['rev-parse', await fetchBase(cwd, base, remote)]);
  if (!(await strictAncestor(cwd, sha, head))) {
    return { relation: 'gone' };
  }
  return head === sha ? { relation: 'same' } : { relation: 'newer', head };
}

export async function deleteBranch(repo: Repo, branch: string): Promise<boolean> {
  return succeeds(repo.root, ['branch', '-D', branch]);
}

export async function deleteRemoteBranch(
  repo: Repo,
  remote: string,
  branch: string,
  expected: string,
): Promise<boolean> {
  return (await remoteDeleteFailure(repo, remote, branch, expected)) === undefined;
}

export async function remoteDeleteFailure(
  repo: Repo,
  remote: string,
  branch: string,
  expected: string,
): Promise<string | undefined> {
  const ref = `refs/heads/${branch}`;
  const lease = `--force-with-lease=${ref}:${expected}`;
  const args = ['push', '--no-verify', '--no-follow-tags', lease, remote, '--delete', ref];
  const result = await oneFetchAtATime(() => run('git', args, { cwd: repo.root }));
  return succeeded(result) ? undefined : failedWith(`git ${args.join(' ')}`, result);
}

export async function succeeds(cwd: string, args: string[]): Promise<boolean> {
  return succeeded(await run('git', args, { cwd, question: true }));
}

export async function git(cwd: string, args: string[]): Promise<string> {
  return must('git', args, { cwd });
}

export function gitWithoutHooks(cwd: string, args: string[]): Promise<string> {
  return git(cwd, ['-c', `core.hooksPath=${devNull}`, ...args]);
}
