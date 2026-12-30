import type { RoleTotals, Usage } from './usage.mts';

export type Outcome = 'done' | 'needs-human' | 'skipped' | 'error' | 'stopped';

export type IssueReport = {
  issue: number;
  outcome: Outcome;
  reason?: string;
  ciFixes: number;
  reviewRounds: number;
  ms: number;
  halt?: boolean;
  handedOver?: boolean;
  labelSeen?: boolean;
  unreachable?: boolean;
  blocked?: boolean;
};

export type RunSummary = {
  runId: string;
  logFile: string;
  roles: Record<string, RoleTotals>;
  counts: Record<string, number>;
  total: Usage;
  issues: IssueReport[];
};

export function count(reports: IssueReport[], outcome: Outcome): number {
  return reports.filter((report) => report.outcome === outcome).length;
}
