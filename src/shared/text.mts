export function joinFilled(parts: string[], separator: string): string {
  return parts.filter((part) => part !== '').join(separator);
}

export function oneOf(items: readonly string[]): string {
  return items.length === 1 ? items[0]! : `${items.slice(0, -1).join(', ')} or ${items.at(-1)}`;
}

export function allOf(items: readonly string[]): string {
  return items.length === 1 ? items[0]! : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
}

export function paragraphs(parts: string[]): string {
  return joinFilled(parts, '\n\n');
}

export function lines(output: string): string[] {
  return output.split('\n').filter((line) => line.length > 0);
}

export function truncate(text: string, max: number, ellipsis: string): string {
  return text.length > max ? `${text.slice(0, max - ellipsis.length)}${ellipsis}` : text;
}

export function keepTail(text: string, limit: number | undefined): string {
  return limit !== undefined && text.length > limit ? text.slice(-limit) : text;
}

export function keepLastLines(text: string, limit: number): string {
  const whole = text.trimEnd();
  if (whole.length <= limit) {
    return whole;
  }
  const tail = whole.slice(-limit);
  const startsLine = whole.charAt(whole.length - limit - 1) === '\n';
  return startsLine ? tail : tail.slice(tail.indexOf('\n') + 1);
}

const COMMENT_LIMIT = 65536;

export const AGENT_PREFIX = '### next-issue ·';

export type Participant = { model?: string; thinking?: string };

function publicModelName(model: string | undefined): string {
  const raw = model?.trim() ?? '';
  if (!raw.startsWith('arn:')) {
    return raw;
  }
  const resource = raw.split(':').slice(5).join(':');
  return (
    resource
      .split('/')
      .slice(1)
      .filter((part) => part !== '')
      .at(-1)
      ?.trim() ?? ''
  );
}

export function attributed(prefix: string, { model, thinking }: Participant): string {
  const known = [publicModelName(model), thinking?.trim() ?? '']
    .filter((value) => value !== '')
    .map((value) => `\`${value}\``);
  return joinFilled([prefix, ...known], ' · ');
}

export function agentHeading(agent: string, outcome: string, participant?: Participant): string {
  const heading = `${AGENT_PREFIX} ${agent}: ${outcome}`;
  return participant === undefined ? heading : attributed(heading, participant);
}

export const COMMENT_CUT = '\n\nThis comment was too long for GitHub and was cut.';

export function fitComment(comment: string, cut: string): string {
  if (comment.length <= COMMENT_LIMIT) {
    return comment;
  }
  const end = COMMENT_LIMIT - cut.length;
  const splitsPair = /[\uD800-\uDBFF]/.test(comment.charAt(end - 1));
  return `${comment.slice(0, splitsPair ? end - 1 : end)}${cut}`;
}

const COMMENT_OUTPUT_CHARS = 3000;

export function fenceFor(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  return '`'.repeat(Math.max(3, longest + 1));
}

export function outputBlock(output: string, limit = COMMENT_OUTPUT_CHARS): string {
  const kept = keepTail(output.trim(), limit);
  if (kept === '') {
    return '';
  }
  const fence = fenceFor(kept);
  return `\n\n${fence}\n${kept}\n${fence}\n`;
}

const CLOSING_REFERENCE =
  /(\s*[,;]?\s*(?:and\s+)?)\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)(\s*:\s*|\s+)(?:[\w.-]+\/[\w.-]+#\d+|#\d+|GH-\d+|https?:\/\/\S+\/(?:issues|pull)\/\d+)(?!\w)/gi;

const DROPPED = '\uE000';

const EMPTIED_BRACKETS = /\(\s*(?:\uE000[\s,;]*)+\)|\[\s*(?:\uE000[\s,;]*)+\]|\uE000/g;

const BARE_TYPE = /^\w+(?:\([^)]*\))?!?$/;

const SKIP_INSTRUCTION = /\[(skip ci|ci skip|no ci|skip actions|actions skip)\]/gi;

function withoutSkipInstructions(subject: string): string {
  const cleaned = subject.replace(SKIP_INSTRUCTION, '$1');
  return cleaned === subject ? subject : withoutSkipInstructions(cleaned);
}

export function withoutClosingReferences(subject: string, fallback: string): string {
  const stripped = subject
    .replace(
      CLOSING_REFERENCE,
      (_match, _lead: string, keyword: string, separator: string, offset: number) =>
        offset === 0 && separator.includes(':') ? `${keyword}: ` : DROPPED,
    )
    .replace(EMPTIED_BRACKETS, '')
    .replace(/\s+/g, ' ')
    .replace(/[\s,;:]+$/, '')
    .replace(/^(?:[\s,;:\u2013\u2014]|-(?!\d))+/, '')
    .trim();
  const cleaned = withoutSkipInstructions(stripped);
  const closes = subject.search(CLOSING_REFERENCE) !== -1;
  const unusable = closes && (BARE_TYPE.test(cleaned) || /^[^\p{L}\p{N}-]/u.test(cleaned));
  return cleaned && !unusable ? cleaned : fallback;
}

const SKIP_TRAILER = /^skip-checks[ \t]*:[ \t]*true[ \t]*$\n?/gim;

function tidied(line: string): string {
  return line
    .replace(EMPTIED_BRACKETS, '')
    .replace(/(?<=\S)[ \t]+/g, ' ')
    .replace(/[\s,;:]+$/, '')
    .replace(/^(?:[\s,;:\u2013\u2014]|-(?!\d))+/, '');
}

function cleanedMessage(message: string): string {
  const cleaned = withoutSkipInstructions(message)
    .replace(SKIP_TRAILER, '')
    .replace(CLOSING_REFERENCE, (_match, lead: string) => `${/^\s*/.exec(lead)![0]}${DROPPED}`)
    .split('\n')
    .flatMap((line, index) => {
      if (!line.includes(DROPPED)) {
        return [line];
      }
      const kept = tidied(line);
      if (/[\p{L}\p{N}]/u.test(kept)) {
        return [kept];
      }
      return index === 0 ? [''] : [];
    })
    .join('\n');
  return cleaned === message ? message : cleanedMessage(cleaned);
}

export function withoutClosingOrSkipping(edited: string, original: string): string {
  const [subject = '', ...body] = cleanedMessage(edited.trim()).split('\n');
  const usable = subject !== '' && !BARE_TYPE.test(subject);
  return [usable ? subject : original, ...body].join('\n');
}
