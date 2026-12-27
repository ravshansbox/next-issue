import { sleepUntilStopped } from './children.mts';
import { secondsToMs } from './durations.mts';
import { errorMatches } from './errors.mts';
import {
  defaultCommandTimeoutMs,
  must,
  optionalFlag,
  run,
  type RunOptions,
  type RunResult,
} from './exec.mts';
import type { Repo } from './git.mts';

const NETWORK_TRIES = 3;
export const NETWORK_FAULT =
  /error connecting to|unexpected EOF|connection reset|connection refused|i\/o timeout|TLS handshake timeout|HTTP 50[0234]|Something went wrong while executing your query/i;

export const GITHUB_HOST = 'github.com';

let retrySleep = sleepUntilStopped;

export function setRetrySleep(next = sleepUntilStopped): void {
  retrySleep = next;
}

export function sleepBeforeRetry(ms: number): Promise<void> {
  return retrySleep(ms);
}

export function slug(repo: Repo): string {
  return `${repo.owner}/${repo.name}`;
}

export function hostOf(repo: Repo): string {
  return repo.host ?? GITHUB_HOST;
}

export function commitLink(repo: Repo, sha: string): string {
  return `[\`${sha.slice(0, 7)}\`](https://${hostOf(repo)}/${slug(repo)}/commit/${sha})`;
}

export function repoArg(repo: Repo): string {
  return `${hostOf(repo)}/${slug(repo)}`;
}

export function hostname(repo: Repo): string[] {
  return ['--hostname', hostOf(repo)];
}

export async function retryNetwork<T>(
  fault: RegExp,
  work: () => Promise<T>,
  remainingMs?: () => number,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (attempt >= NETWORK_TRIES || !errorMatches(error, fault)) {
        throw error;
      }
      await retrySleep(Math.min(secondsToMs(attempt), remainingMs?.() ?? Infinity));
    }
  }
}

export async function repeatable(
  repo: Repo,
  args: string[],
  remainingMs?: () => number,
): Promise<string> {
  return retryNetwork(
    NETWORK_FAULT,
    async () => {
      const remaining = remainingMs?.() ?? Infinity;
      if (remaining === 0) {
        throw new Error('No time left to read GitHub.');
      }
      const timeoutMs = Math.min(remaining, defaultCommandTimeoutMs());
      return must('gh', args, { cwd: repo.root, timeoutMs });
    },
    remainingMs,
  );
}

function withRepo(repo: Repo, args: string[]): string[] {
  return [...args, '--repo', repoArg(repo)];
}

export async function gh(repo: Repo, args: string[]): Promise<string> {
  return repeatable(repo, withRepo(repo, args));
}

export async function ghJson<T>(repo: Repo, args: string[]): Promise<T> {
  return JSON.parse(await gh(repo, args)) as T;
}

export async function viewJson<T>(repo: Repo, issue: number, fields: string): Promise<T> {
  return ghJson<T>(repo, ['issue', 'view', String(issue), '--json', fields]);
}

export async function ghOnce(repo: Repo, args: string[], input?: string): Promise<string> {
  return must('gh', withRepo(repo, args), { cwd: repo.root, input });
}

export async function ghRun(
  repo: Repo,
  args: string[],
  options: RunOptions = {},
): Promise<RunResult> {
  return run('gh', withRepo(repo, args), { ...options, cwd: repo.root });
}

export async function ghApi(
  repo: Repo,
  path: string,
  jq: string,
  { paginate = false, remainingMs }: { paginate?: boolean; remainingMs?: () => number } = {},
): Promise<string> {
  return repeatable(
    repo,
    [
      'api',
      ...hostname(repo),
      ...optionalFlag(paginate, '--paginate'),
      `repos/${slug(repo)}/${path}`,
      '--jq',
      jq,
    ],
    remainingMs,
  );
}

export type Named = { name: string };

export function names(items: Named[]): string[] {
  return items.map((item) => item.name);
}
