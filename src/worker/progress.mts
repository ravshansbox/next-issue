import { CLIS, HUNT_SEVERITIES } from '../shared/config.mts';
import { minutesToMs } from '../shared/durations.mts';
import type { IssueStep, Progress, Queue, RunningIssue } from '../shared/protocol.mts';
import type { Fields } from '../shared/render.mts';

const STEPS: Record<string, IssueStep> = {
  'implement.start': 'implementing',
  'review.start': 'reviewing',
  'fix.start': 'fixing',
  'commit-fix.start': 'fixing',
  'land.start': 'landing',
  'ci-checks.start': 'waiting-for-checks',
};

export function startProgress(hunting = false): Progress {
  return { status: 'running', hunting, issues: [], looking: true };
}

export function applyEvent(progress: Progress, record: Fields): Progress {
  const kind = record['kind'];
  if (kind === 'run.start') {
    return {
      ...progress,
      cli: CLIS.find((cli) => cli === record['cli']),
      model: modelOf(record),
      huntSeverity:
        HUNT_SEVERITIES.find((severity) => severity === record['huntSeverity']) ??
        progress.huntSeverity,
    };
  }
  if (kind === 'config.reload') {
    return { ...progress, model: modelOf(record) };
  }
  if (kind === 'issues.fail') {
    return { ...progress, error: String(record['error']) };
  }
  if (kind === 'issues') {
    const waiting = record['waiting'];
    return { ...progress, waiting: Array.isArray(waiting) ? waiting : [] };
  }
  if (kind === 'queue') {
    const running = new Set(progress.issues.map((entry) => entry.issue));
    const known = new Map(progress.blocked?.issues.map((entry) => [entry.issue, entry]));
    const blocked = without(record['blocked'] as Queue, running);
    const ready = without(record['ready'] as Queue, running);
    const unchecked = new Set(record['unchecked'] as number[]);
    const shown = new Set(progress.ready?.issues.map((entry) => entry.issue));
    return {
      ...progress,
      resumable: ready.issues.map((entry) => entry.issue),
      ready: {
        ...ready,
        issues: ready.issues.filter(
          (entry) => !unchecked.has(entry.issue) || shown.has(entry.issue),
        ),
      },
      pending: without(record['pending'] as Queue, running),
      blocked: {
        ...blocked,
        issues: blocked.issues.map((entry) => known.get(entry.issue) ?? entry),
      },
    };
  }
  if (kind === 'queue.resumable' && progress.ready !== undefined) {
    const blocked = new Set(record['blocked'] as number[]);
    const issues = (progress.resumable ?? [])
      .filter((issue) => !blocked.has(issue))
      .map((issue) => ({ issue }));
    return { ...progress, ready: { ...progress.ready, issues } };
  }
  if (kind === 'queue.blockers' && progress.blocked !== undefined) {
    const blockers = record['blockers'] as Record<number, string[]>;
    const issues = progress.blocked.issues.map((entry) => {
      const blockedBy = blockers[entry.issue];
      return blockedBy === undefined ? entry : { issue: entry.issue, blockedBy };
    });
    return { ...progress, blocked: { ...progress.blocked, issues } };
  }
  if (kind === 'watch.wait' && typeof record['minutes'] === 'number') {
    const time = typeof record['ts'] === 'string' ? Date.parse(record['ts']) : Date.now();
    const nextLook = new Date(time + minutesToMs(record['minutes'])).toISOString();
    return { ...progress, looking: false, nextLook };
  }
  if (kind === 'watch.wake') {
    const { nextLook: _nextLook, ...rest } = progress;
    return { ...rest, looking: true };
  }
  if (kind === 'hunt.start') {
    return { ...progress, hunt: true };
  }
  if (kind === 'hunt.end') {
    const { hunt: _hunt, ...rest } = progress;
    return rest;
  }
  const issue = record['issue'];
  if (typeof kind !== 'string' || typeof issue !== 'number') {
    return progress;
  }
  if (kind === 'issue.start') {
    const started = new Set([issue]);
    return {
      ...progress,
      issues: [...withoutIssue(progress, issue), { issue }],
      ...(progress.ready && { ready: without(progress.ready, started) }),
      ...(progress.resumable && {
        resumable: progress.resumable.filter((waiting) => waiting !== issue),
      }),
      ...(progress.pending && { pending: without(progress.pending, started) }),
      ...(progress.blocked && { blocked: without(progress.blocked, started) }),
    };
  }
  if (kind === 'issue.end' || kind === 'issue.error') {
    return { ...progress, issues: withoutIssue(progress, issue) };
  }
  const step = STEPS[kind];
  if (step === undefined || !progress.issues.some((running) => running.issue === issue)) {
    return progress;
  }
  const round =
    step === 'reviewing' && typeof record['round'] === 'number' ? record['round'] : undefined;
  const entry: RunningIssue = { issue, step, ...(round === undefined ? {} : { round }) };
  return {
    ...progress,
    issues: progress.issues.map((running) => (running.issue === issue ? entry : running)),
  };
}

function modelOf(record: Fields): string | undefined {
  return typeof record['model'] === 'string' ? record['model'] : undefined;
}

function without(queue: Queue, numbers: ReadonlySet<number>): Queue {
  return { ...queue, issues: queue.issues.filter((entry) => !numbers.has(entry.issue)) };
}

function withoutIssue(progress: Progress, issue: number): RunningIssue[] {
  return progress.issues.filter((running) => running.issue !== issue);
}
