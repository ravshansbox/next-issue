import { setTimeout as delay } from 'node:timers/promises';
import { type CheckState, pollChecks, type PollOptions } from './check-poll.mts';
import { secondsToMs } from '../shared/durations.mts';
import { errorMatches } from '../shared/errors.mts';
import { gh, ghApi } from '../shared/gh.mts';
import type { Repo } from '../shared/git.mts';
import { runLogs } from './run-logs.mts';

type BaseRun = {
  databaseId: number;
  name: string;
  status: string;
  conclusion: string;
  attempt: number;
  event: string;
  branch: string;
  jobs?: Job[];
  fetched?: Job[];
};

type Job = {
  databaseId: number;
  name: string;
  status: string;
  conclusion: string;
  started_at: string;
  completed_at: string;
  overran?: boolean;
};

type Check = { name: string; status: string; conclusion: string; url: string };

type CheckRun = {
  name: string;
  status: string;
  conclusion: string | null;
  app: string;
  url: string | null;
};

type CommitStatus = { name: string; state: string; url: string | null };

const RESTART_TRIES = 10;

const ALREADY_RUNNING = /already running/i;

export type Restarted = { id: number; attempt: number };

const ACTIONS_APP = 'github-actions';

const FAILED_STATES = new Set(['failure', 'error']);

const AWAITS_APPROVAL = 'action_required';

const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure', AWAITS_APPROVAL]);

const TIME_LIMIT = /^The job\b.* has exceeded the maximum execution time of /i;

const FAIL_FAST = /^The strategy configuration was canceled because/i;

const CUT = 'cut';

const INCONCLUSIVE = 'inconclusive';

const PASSING_CONCLUSIONS = new Set(['success', 'neutral', 'skipped']);

const KNOWN_CONCLUSIONS = new Set([...PASSING_CONCLUSIONS, ...FAILED_CONCLUSIONS, 'cancelled']);

function jsonLines<T>(raw: string): T[] {
  return raw
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as T);
}

async function baseRuns(
  repo: Repo,
  sha: string,
  branch: string,
  ignored: string[],
  remainingMs?: () => number,
): Promise<BaseRun[]> {
  const runs = await ghApi(
    repo,
    `actions/runs?head_sha=${sha}&per_page=100`,
    '.workflow_runs[] | {databaseId: .id, name, status, conclusion: (.conclusion // ""), attempt: .run_attempt, event, branch: (.head_branch // "")} | @json',
    { paginate: true, remainingMs },
  );
  const pushed = jsonLines<BaseRun>(runs).filter(
    (entry) => entry.event === 'push' && entry.branch === branch,
  );
  const timed = await Promise.all(pushed.map((entry) => withTimeLimits(repo, entry, remainingMs)));
  if (ignored.length === 0) {
    return timed;
  }
  const judged = await Promise.all(
    timed.map((entry) => withoutIgnored(repo, entry, ignored, remainingMs)),
  );
  return judged.filter((entry) => entry !== undefined);
}

async function runJobs(repo: Repo, run: BaseRun, remainingMs?: () => number): Promise<Job[]> {
  return jsonLines<Job>(
    await ghApi(
      repo,
      `actions/runs/${run.databaseId}/jobs?filter=latest&per_page=100`,
      '.jobs[] | {databaseId: .id, name, status, conclusion: (.conclusion // ""), started_at: (.started_at // ""), completed_at: (.completed_at // "")} | @json',
      { paginate: true, remainingMs },
    ),
  );
}

async function withTimeLimits(
  repo: Repo,
  run: BaseRun,
  remainingMs?: () => number,
): Promise<BaseRun> {
  if (run.status !== 'completed' || !['cancelled', 'failure'].includes(run.conclusion)) {
    return run;
  }
  let realCancel = false;
  const jobs = await Promise.all(
    (await runJobs(repo, run, remainingMs)).map(async (job) => {
      if (job.conclusion !== 'cancelled') {
        return job;
      }
      const messages = jsonLines<string>(
        await ghApi(
          repo,
          `check-runs/${job.databaseId}/annotations?per_page=100`,
          '.[] | .message | @json',
          { paginate: true, remainingMs },
        ),
      );
      if (messages.some((text) => TIME_LIMIT.test(text))) {
        return { ...job, conclusion: 'timed_out', overran: true };
      }
      realCancel ||= !messages.some((text) => FAIL_FAST.test(text));
      return job;
    }),
  );
  if (!jobs.some((job) => job.overran)) {
    return { ...run, fetched: jobs };
  }
  return { ...run, conclusion: realCancel ? run.conclusion : 'failure', jobs };
}

async function withoutIgnored(
  repo: Repo,
  run: BaseRun,
  ignored: string[],
  remainingMs?: () => number,
): Promise<BaseRun | undefined> {
  const waiting = run.status === 'waiting';
  if (!waiting && (run.status !== 'completed' || run.conclusion === 'success')) {
    return run;
  }
  const jobs = run.jobs ?? run.fetched ?? (await runJobs(repo, run, remainingMs));
  if (jobs.length === 0) {
    return run;
  }
  const kept = jobs.filter((job) => !ignored.includes(job.name));
  if (waiting) {
    return passedWhileIgnoredWait(run, jobs, kept);
  }
  if (kept.length === jobs.length || unexplainedFailure(run, jobs)) {
    return run;
  }
  if (kept.length === 0) {
    return undefined;
  }
  if (!kept.every(completedJob)) {
    return { ...run, status: 'in_progress', conclusion: '', jobs: kept };
  }
  return {
    ...run,
    conclusion: jobsConclusion(kept, run.conclusion, jobs),
    jobs: kept,
  };
}

function passedWhileIgnoredWait(run: BaseRun, jobs: Job[], kept: Job[]): BaseRun {
  const passed =
    kept.length > 0 &&
    !jobs.every(completedJob) &&
    kept.every(completedJob) &&
    jobsConclusion(kept, 'success', jobs) === 'success';
  return passed ? { ...run, status: 'completed', conclusion: 'success', jobs: kept } : run;
}

function unexplainedFailure(run: BaseRun, jobs: Job[]): boolean {
  return failedRun(run) && run.conclusion !== AWAITS_APPROVAL && !jobs.some(failedRun);
}

function completedJob(job: Job): boolean {
  return job.status === 'completed';
}

function skippedAfterFailure(job: Job, jobs: Job[]): boolean {
  return (
    job.conclusion === 'skipped' &&
    jobs
      .filter(failedRun)
      .some(
        (failed) =>
          job.started_at === '' ||
          failed.completed_at === '' ||
          job.started_at >= failed.completed_at,
      )
  );
}

function jobsConclusion(kept: Job[], runConclusion: string, jobs: Job[]): string {
  if (kept.some((job) => job.conclusion === AWAITS_APPROVAL)) {
    return AWAITS_APPROVAL;
  }
  const cancelled = kept.some((job) => job.conclusion === 'cancelled');
  const incomplete = cancelled || kept.some((job) => job.conclusion === 'skipped');
  if (runConclusion === 'cancelled' && incomplete) {
    return 'cancelled';
  }
  if (kept.some(failedRun)) {
    return 'failure';
  }
  if ((cancelled && jobs.some(failedRun)) || kept.some((job) => skippedAfterFailure(job, jobs))) {
    return CUT;
  }
  if (cancelled) {
    return 'cancelled';
  }
  if (
    !KNOWN_CONCLUSIONS.has(runConclusion) ||
    kept.some((job) => !KNOWN_CONCLUSIONS.has(job.conclusion))
  ) {
    return INCONCLUSIVE;
  }
  return 'success';
}

async function externalChecks(
  repo: Repo,
  sha: string,
  ignored: string[],
  remainingMs?: () => number,
): Promise<Check[]> {
  const [runs, statuses] = await Promise.all([
    ghApi(
      repo,
      `commits/${sha}/check-runs?per_page=100`,
      '.check_runs[] | {name, status, conclusion, app: .app.slug, url: .details_url} | @json',
      { paginate: true, remainingMs },
    ),
    ghApi(
      repo,
      `commits/${sha}/status?per_page=100`,
      '.statuses[] | {name: .context, state, url: .target_url} | @json',
      { paginate: true, remainingMs },
    ),
  ]);
  const checkRuns = jsonLines<CheckRun>(runs)
    .filter((entry) => entry.app !== ACTIONS_APP)
    .map((entry) => ({
      name: entry.name,
      status: entry.status,
      conclusion: entry.conclusion === 'action_required' ? 'failure' : (entry.conclusion ?? ''),
      url: entry.url ?? '',
    }));
  const commitStatuses = jsonLines<CommitStatus>(statuses).map((entry) => ({
    name: entry.name,
    status: entry.state === 'pending' ? 'pending' : 'completed',
    conclusion: FAILED_STATES.has(entry.state) ? 'failure' : entry.state,
    url: entry.url ?? '',
  }));
  return [...checkRuns, ...commitStatuses].filter((entry) => !ignored.includes(entry.name));
}

async function baseChecks(
  repo: Repo,
  sha: string,
  branch: string,
  restarted: Restarted[],
  ignored: string[],
  remainingMs: () => number,
): Promise<{ runs: BaseRun[]; external: Check[]; rerunning: boolean }> {
  const [runs, external] = await Promise.all([
    baseRuns(repo, sha, branch, ignored, remainingMs),
    externalChecks(repo, sha, ignored, remainingMs),
  ]);
  const rerunning = restarted.some(
    (entry) =>
      !runs.some(
        (run) =>
          run.databaseId === entry.id && run.attempt > entry.attempt && run.status === 'completed',
      ),
  );
  return { runs, external, rerunning };
}

function failedRun(entry: { status: string; conclusion: string }): boolean {
  return entry.status === 'completed' && FAILED_CONCLUSIONS.has(entry.conclusion);
}

function rerunnable(entry: BaseRun): boolean {
  return failedRun(entry) && entry.conclusion !== AWAITS_APPROVAL && !(entry.attempt > 1);
}

function baseState(runs: BaseRun[], external: Check[]): CheckState {
  const checks = [...runs, ...external];
  if (!checks.every((entry) => entry.status === 'completed')) {
    return 'pending';
  }
  if (checks.some((entry) => entry.conclusion === 'cancelled')) {
    return 'cancelled';
  }
  if (checks.some(failedRun)) {
    return 'fail';
  }
  if (checks.some((entry) => entry.conclusion === CUT)) {
    return 'cut';
  }
  return checks.some((entry) => !KNOWN_CONCLUSIONS.has(entry.conclusion)) ? INCONCLUSIVE : 'pass';
}

export function waitForCiChecks(
  repo: Repo,
  sha: string,
  branch: string,
  options: PollOptions,
  restarted: Restarted[] = [],
  ignored: string[] = [],
): Promise<CheckState> {
  let read: { runs: BaseRun[]; external: Check[]; rerunning: boolean } = {
    runs: [],
    external: [],
    rerunning: false,
  };
  return pollChecks(
    {
      list: async (remainingMs) => {
        read = await baseChecks(repo, sha, branch, restarted, ignored, remainingMs);
        return read.runs.length + read.external.length === 0 && !read.rerunning ? 'none' : 'some';
      },
      watch: async () => (read.rerunning ? 'pending' : baseState(read.runs, read.external)),
    },
    options,
  );
}

export async function rerunFailedCi(
  repo: Repo,
  sha: string,
  branch: string,
  started: (run: Restarted) => void = () => {},
  ignored: string[] = [],
): Promise<string[]> {
  const failed = (await baseRuns(repo, sha, branch, ignored)).filter(rerunnable);
  for (const entry of failed) {
    await rerun(repo, entry.databaseId);
    started({ id: entry.databaseId, attempt: entry.attempt });
  }
  if (failed.length > 0) {
    await waitForRestart(repo, sha, branch, failed, ignored);
  }
  return failed.map((entry) => String(entry.databaseId));
}

async function rerun(repo: Repo, id: number): Promise<void> {
  try {
    await gh(repo, ['run', 'rerun', String(id), '--failed']);
  } catch (error) {
    if (!errorMatches(error, ALREADY_RUNNING)) {
      throw error;
    }
  }
}

async function waitForRestart(
  repo: Repo,
  sha: string,
  branch: string,
  failed: BaseRun[],
  ignored: string[],
): Promise<void> {
  for (let attempt = 1; attempt <= RESTART_TRIES; attempt += 1) {
    const runs = await baseRuns(repo, sha, branch, ignored);
    const restarted = failed.every((entry) =>
      runs.some((run) => run.databaseId === entry.databaseId && run.attempt > entry.attempt),
    );
    if (restarted) {
      return;
    }
    await delay(secondsToMs(1));
  }
}

function jobLog(run: BaseRun, job: Job) {
  const heading = `## ${run.name} / ${job.name}`;
  const view = ['--job', String(job.databaseId)];
  return job.overran
    ? {
        heading: `${heading}\nThe job exceeded its time limit (\`timeout-minutes\`). The end of its log follows.`,
        view,
        wholeLog: true,
      }
    : { heading, view };
}

export async function failedCiLogs(
  repo: Repo,
  sha: string,
  branch: string,
  maxChars: number,
  ignored: string[] = [],
): Promise<string> {
  const failed = (await baseRuns(repo, sha, branch, ignored))
    .filter(failedRun)
    .flatMap((entry) =>
      entry.jobs === undefined
        ? [{ heading: `## ${entry.name}`, view: [String(entry.databaseId)] }]
        : entry.jobs.filter(failedRun).map((job) => jobLog(entry, job)),
    );
  const external = (await externalChecks(repo, sha, ignored)).filter(failedRun).map((entry) => ({
    heading: entry.url === '' ? `## ${entry.name}` : `## ${entry.name}\n${entry.url}`,
    view: undefined,
  }));
  return runLogs(repo, [...failed, ...external], maxChars);
}
