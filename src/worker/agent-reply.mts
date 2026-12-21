const MARKER = /^(commit|summary|unrelated|resolved|done|question|no-tests):[^\S\r\n]*(.*)$/i;

const FILED_ISSUE = /^issue:[^\S\r\n]*(\S+)[^\S\r\n]*$/;

const PLACEHOLDERS = new Set(['', 'none', 'n/a', '-']);

function isPlaceholder(value: string): boolean {
  return PLACEHOLDERS.has(value.replace(/[.!\s]+$/, '').toLowerCase());
}

function unwrap(line: string): string {
  return line.replace(/^(`+)\s*(.*?)\s*\1$/, '$2');
}

function markerValues(lines: string[], tag: string): string[] {
  return lines.flatMap((line) => {
    const match = MARKER.exec(unwrap(line));
    return match && match[1]!.toLowerCase() === tag ? [match[2]!.trim()] : [];
  });
}

function isMarker(line: string): boolean {
  return MARKER.test(unwrap(line));
}

function replyLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/);
}

function isFence(line: string): boolean {
  return /^\s*(`{3,}|~{3,})[^`]*$/.test(line);
}

function linesOutsideFences(text: string): string[] {
  let openFence: string | undefined;
  return replyLines(text).filter((line) => {
    if (isFence(line)) {
      const fence = /^\s*(`+|~+)/.exec(line)![1]!;
      if (openFence === undefined) {
        openFence = fence;
      } else if (fence[0] === openFence[0] && fence.length >= openFence.length) {
        openFence = undefined;
      }
      return false;
    }
    return openFence === undefined;
  });
}

function closingLines(text: string): string[] {
  const lines = replyLines(text).filter((line) => line.trim() !== '' && !isFence(line));
  let start = lines.length;
  while (start > 0 && isMarker(lines[start - 1]!)) {
    start -= 1;
  }
  return lines.slice(start);
}

function parseTagged(lines: string[], tag: string): string | undefined {
  const note = markerValues(lines, tag).at(-1);
  return note === undefined || isPlaceholder(note) ? undefined : note;
}

export function parseUnrelated(text: string): string | undefined {
  return parseTagged(closingLines(text), 'unrelated');
}

export function parseResolved(text: string): string | undefined {
  return parseTagged(closingLines(text), 'resolved');
}

export function parseDone(text: string): string | undefined {
  return parseTagged(linesOutsideFences(text), 'done');
}

export function parseNoTests(text: string): string | undefined {
  return parseTagged(linesOutsideFences(text), 'no-tests');
}

export function parseSummary(text: string): string | undefined {
  return parseTagged(linesOutsideFences(text), 'summary');
}

export function parseQuestions(text: string): string[] {
  return markerValues(linesOutsideFences(text), 'question')
    .map((question) => question.replace(/^\d+[.)]\s*/, '').trim())
    .filter((question) => !isPlaceholder(question));
}

export function parseIssues(text: string): string[] {
  return replyLines(text).flatMap((line) => {
    const match = FILED_ISSUE.exec(unwrap(line));
    return match ? [match[1]!] : [];
  });
}

export function parseCommitSubject(text: string, fallback: string): string {
  const subject = markerValues(linesOutsideFences(text), 'commit')
    .at(-1)
    ?.replace(/^`+|`+$/g, '')
    .trim();
  return subject || fallback;
}
