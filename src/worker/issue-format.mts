export const ISSUE_SECTIONS = [
  'Problem',
  'Context and findings',
  'Decisions',
  'Acceptance criteria',
  'Out of scope',
  'Open questions',
] as const;

const OPEN_QUESTIONS = /^ {0,3}#{1,6}[^\S\r\n]+Open questions(?:[^\S\r\n]+#+)?[^\S\r\n]*$/im;

const TASK = /^ {0,3}[-*+] \[[ xX]\] /;
const DONE_TASK = /^ {0,3}[-*+] \[[xX]\] /;
const DISCARDED = /^<!-- discarded: (.*) -->$/;
export function numbered(items: string[]): string {
  return items.map((item, index) => `${index + 1}. ${item}`).join('\n');
}

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HEADING = /^ {0,3}(#{1,6})[^\S\r\n]/;

type Line = { index: number; length: number; text: string };

function unfenced(body: string): Line[] {
  const found = [];
  let fence = '';
  let index = 0;
  for (const text of body.split('\n')) {
    const marker = FENCE.exec(text.replace(/\r$/, ''));
    if (fence === '') {
      if (marker !== null && !(marker[1]![0] === '`' && marker[2]!.includes('`'))) {
        fence = marker[1]!;
      } else {
        found.push({ index, length: text.length, text });
      }
    } else if (
      marker !== null &&
      marker[1]![0] === fence[0] &&
      marker[1]!.length >= fence.length &&
      marker[2]!.trim() === ''
    ) {
      fence = '';
    }
    index += text.length + 1;
  }
  return found;
}

function headings(body: string): Line[] {
  return unfenced(body).filter((line) => HEADING.test(line.text));
}

export function withOpenQuestions(body: string, questions: string[]): string {
  const list = numbered(questions);
  const all = headings(body);
  const position = all.findIndex((line) => OPEN_QUESTIONS.test(line.text));
  if (position === -1) {
    const kept = body.trimEnd();
    return `${kept === '' ? '' : `${kept}\n\n`}## Open questions\n\n${list}`;
  }
  const heading = all[position]!;
  const start = heading.index + heading.length;
  const level = HEADING.exec(heading.text)![1]!.length;
  const next = all.slice(position + 1).find((line) => HEADING.exec(line.text)![1]!.length <= level);
  const end = next === undefined ? body.length : next.index;
  const section = body.slice(start, end).trimEnd();
  const rest = body.slice(end);
  return `${body.slice(0, start)}${section}\n\n${list}${rest === '' ? '' : `\n\n${rest}`}`;
}

export function taskLines(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((line) => TASK.test(line))
    .join('\n');
}

function step(line: string): string {
  return line.replace(TASK, '').trim();
}

function doneSteps(tasks: string): string[] {
  return tasks
    .split('\n')
    .filter((line) => DONE_TASK.test(line))
    .map(step);
}

function unticked(tasks: string, discarded: (step: string) => boolean): string {
  return tasks
    .split('\n')
    .map((line) => (discarded(step(line)) ? line.replace(/\[[xX]\]/, '[ ]') : line))
    .join('\n');
}

export function retainedTasks(previous: string, tasks: string): string {
  const done = previous.split('\n').filter((line) => DONE_TASK.test(line));
  const ticked = new Set(done.map(step));
  const listed = tasks === '' ? [] : tasks.split('\n');
  const listedSteps = new Set(listed.map(step));
  return [
    ...done.filter((line) => !listedSteps.has(step(line))),
    ...listed.map((line) => (ticked.has(step(line)) ? line.replace('[ ]', '[x]') : line)),
  ].join('\n');
}

export function untickedTasks(started: string, tasks: string): string {
  const done = new Set(doneSteps(started));
  return unticked(tasks, (listed) => !done.has(listed));
}

export function savedPlan(tasks: string, published: string): string {
  const done = new Set(doneSteps(tasks));
  const discarded = doneSteps(published).filter((listed) => !done.has(listed));
  return [tasks, ...discarded.map((listed) => `<!-- discarded: ${listed} -->`)].join('\n');
}

function discardedSteps(saved: string): string[] {
  return saved.split(/\r?\n/).flatMap((line) => DISCARDED.exec(line)?.[1] ?? []);
}

export function discardedTasks(saved: string): string {
  return discardedSteps(saved)
    .map((listed) => `- [x] ${listed}`)
    .join('\n');
}

export function withoutDiscarded(published: string, saved: string): string {
  const discarded = new Set(discardedSteps(saved));
  return unticked(published, (listed) => discarded.has(listed));
}
