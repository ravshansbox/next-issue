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

export function fencedLines(text: string): { line: string; fenced: boolean }[] {
  let openFence: string | undefined;
  return replyLines(text).map((line) => {
    if (isFence(line)) {
      const fence = /^\s*(`+|~+)/.exec(line)![1]!;
      if (openFence === undefined) {
        openFence = fence;
      } else if (fence[0] === openFence[0] && fence.length >= openFence.length) {
        openFence = undefined;
      }
      return { line, fenced: true };
    }
    return { line, fenced: openFence !== undefined };
  });
}

function linesOutsideFences(text: string): string[] {
  return fencedLines(text).flatMap(({ line, fenced }) => (fenced ? [] : [line]));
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
  const blocks: [string, ...string[]][] = [];
  let open: string[] | undefined;
  for (const { line, fenced } of fencedLines(text)) {
    const match = fenced ? null : MARKER.exec(unwrap(line));
    if (match === null) {
      open?.push(line);
    } else if (match[1]!.toLowerCase() === 'question') {
      const block: [string] = [match[2]!.replace(/^\d+[.)]\s*/, '').trim()];
      blocks.push(block);
      open = block;
    } else {
      open = undefined;
    }
  }
  return blocks
    .filter(([question]) => !isPlaceholder(question))
    .map((block) => block.join('\n').trimEnd());
}

export function parseIssues(text: string): string[] {
  return replyLines(text).flatMap((line) => {
    const match = FILED_ISSUE.exec(unwrap(line));
    return match ? [match[1]!] : [];
  });
}

export function parseCandidates(text: string): string[] {
  return linesOutsideFences(text).flatMap((line) => {
    const value = /^candidate:[^\S\r\n]*(.*)$/i.exec(unwrap(line))?.[1]?.trim() ?? '';
    return isPlaceholder(value) ? [] : [value];
  });
}

export function parseCommitSubject(text: string, fallback: string): string {
  const subject = unwrap(markerValues(linesOutsideFences(text), 'commit').at(-1) ?? '');
  return /^`*$/.test(subject) ? fallback : subject;
}
