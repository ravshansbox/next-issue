import { isRecord } from '../shared/records.mts';
import { agentHeading, paragraphs } from '../shared/text.mts';

type Severity = 'blocking' | 'minor';

export type Finding = {
  severity: Severity;
  detail: string;
};

export type Verdict = {
  summary: string;
  findings: Finding[];
};

function isSeverity(value: unknown): value is Severity {
  return value === 'blocking' || value === 'minor';
}

function readFinding(item: unknown): Finding | undefined {
  if (!isRecord(item)) {
    return undefined;
  }
  const { severity, detail } = item;
  if (!isSeverity(severity) || typeof detail !== 'string') {
    return undefined;
  }
  return { severity, detail };
}

export function readVerdict(value: unknown): Verdict | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { summary, findings } = value;
  if (typeof summary !== 'string' || !Array.isArray(findings)) {
    return undefined;
  }
  const checked: Finding[] = [];
  for (const item of findings) {
    const finding = readFinding(item);
    if (finding === undefined) {
      return undefined;
    }
    checked.push(finding);
  }
  return { summary, findings: checked };
}

const JSON_FENCE = /```json[^\S\n]*\n/gi;
const FENCE = '```';

function tryParseJson(text: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(text) };
  } catch {
    return undefined;
  }
}

export function parseVerdict(text: string): Verdict | undefined {
  return parseLastBlock(text, readVerdict);
}

export function parseLastBlock<T>(
  text: string,
  read: (value: unknown) => T | undefined,
): T | undefined {
  const fences = [...text.matchAll(JSON_FENCE)];
  const last = fences.at(-1);
  if (last === undefined) {
    return undefined;
  }
  for (const fence of fences.toReversed()) {
    const block = readBlock(text, fence.index + fence[0].length);
    if (block === undefined) {
      continue;
    }
    if (block.end < last.index) {
      return undefined;
    }
    const found = read(block.value);
    if (found !== undefined) {
      return found;
    }
  }
  return undefined;
}

function readBlock(text: string, start: number): { value: unknown; end: number } | undefined {
  for (let end = text.indexOf(FENCE, start); end !== -1; end = text.indexOf(FENCE, end + 1)) {
    const parsed = tryParseJson(text.slice(start, end));
    if (parsed !== undefined) {
      return { value: parsed.value, end };
    }
  }
  return undefined;
}

export function blockingFindings(verdict: Verdict): Finding[] {
  return verdict.findings.filter((finding) => finding.severity === 'blocking');
}

export function openFindings(verdict: Verdict, lastRound: boolean): Finding[] {
  return lastRound ? blockingFindings(verdict) : verdict.findings;
}

const LEFT =
  'The findings above stay as they are: no blocking finding is open and the review budget is spent.';

function findingLines(verdict: Verdict): string {
  return verdict.findings
    .map((finding) => `- **${finding.severity}** ${finding.detail}`)
    .join('\n');
}

export function panelSummary(verdicts: Verdict[]): string {
  return verdicts.length === 1
    ? verdicts[0]!.summary
    : verdicts.map((verdict, index) => `Reviewer ${index + 1}: ${verdict.summary}`).join(' ');
}

type Participant = { model?: string; thinking?: string };

export type Participants = { reviewers: Participant[]; judge?: Participant };

function participantHeading(role: string, { model, thinking }: Participant): string {
  return `### ${role} · \`${model ?? 'default'}\` · \`${thinking ?? 'default'}\``;
}

function reviewerHeadings({ reviewers }: Participants): string[] {
  return reviewers.map((reviewer, index) =>
    participantHeading(reviewers.length === 1 ? 'Reviewer' : `Reviewer ${index + 1}`, reviewer),
  );
}

export function formatVerdict(
  reviewed: Verdict | Verdict[],
  open: Finding[],
  participants: Participants,
): string {
  const verdicts = [reviewed].flat();
  const approved = open.length === 0;
  const head = agentHeading('Review', approved ? 'approved' : 'changes requested');
  const { judge } = participants;
  const reviewers = reviewerHeadings(participants);
  const headings =
    judge === undefined
      ? reviewers
      : [[...reviewers, participantHeading('Judge', judge)].join('\n\n')];
  const sections = verdicts.flatMap((verdict, index) => [
    headings[index]!,
    verdict.summary,
    findingLines(verdict),
  ]);
  const note = approved && verdicts.some((verdict) => verdict.findings.length > 0) ? LEFT : '';
  return paragraphs([head, ...sections, note]);
}

export function formatFindings(findings: Finding[]): string {
  return findings.map((finding) => `- ${finding.detail}`).join('\n');
}
