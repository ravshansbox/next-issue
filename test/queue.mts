import { statusText } from '../src/cli/switch-run.mts';
import type { Issue } from '../src/shared/github.mts';
import { hasLabel } from '../src/shared/labels.mts';
import { applyEvent, startProgress } from '../src/worker/progress.mts';
import { type Harness, ISSUE } from './harness.mts';

export type Queue = { pending?: Issue[]; blocked?: Issue[]; waiting?: Issue[] };

export function queued(number: number, labels = ISSUE.labels): Issue {
  return {
    ...ISSUE,
    number,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, number)).toISOString(),
    labels,
  };
}

export function queuedRange(first: number, last: number): Issue[] {
  return Array.from({ length: last - first + 1 }, (_, index) => queued(first + index));
}

export function answerQueue(target: Harness, queue: Queue): void {
  target.context.ports.openIssues = async (_repo, limit, required, without, _every, blocked) => {
    const found = blocked === undefined ? queue.waiting : blocked ? queue.blocked : queue.pending;
    return (found ?? [])
      .filter(
        (issue) =>
          required.every((label) => hasLabel(issue.labels, label)) &&
          !(without ?? []).some((label) => hasLabel(issue.labels, label)),
      )
      .slice(0, limit);
  };
}

export function queueLines(target: Harness): string[] {
  return statusText('1.0.0', '1.0.0', target.events.reduce(applyEvent, startProgress()))
    .split('\n')
    .filter((line) =>
      /^(waiting for a person|ready to resume|pending|blocked|issues)\b/.test(line),
    );
}
