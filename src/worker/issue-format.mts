export const ISSUE_SECTIONS = [
  'Problem',
  'Context and findings',
  'Decisions',
  'Acceptance criteria',
  'Out of scope',
  'Open questions',
] as const;

const OPEN_QUESTIONS = /^ {0,3}#{1,6}[^\S\r\n]+Open questions(?:[^\S\r\n]+#+)?[^\S\r\n]*$/im;

const PLAN = /^ {0,3}##[^\S\r\n]+Plan(?:[^\S\r\n]+#+)?[^\S\r\n]*$/im;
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

export function withoutDiscarded(published: string, saved: string): string {
  const discarded = new Set(
    saved.split(/\r?\n/).flatMap((line) => DISCARDED.exec(line)?.[1] ?? []),
  );
  return unticked(published, (listed) => discarded.has(listed));
}

function planSection(body: string): { heading: Line; tasks: Line[] } | undefined {
  const lines = unfenced(body);
  const position = lines.findIndex((line) => PLAN.test(line.text));
  if (position === -1) {
    return undefined;
  }
  const after = lines.slice(position + 1);
  const next = after.findIndex((line) => HEADING.test(line.text));
  const heading = lines[position]!;
  return {
    heading,
    tasks: after.slice(0, next === -1 ? after.length : next).filter((line) => TASK.test(line.text)),
  };
}

export function planOf(body: string): string {
  return taskLines(
    planSection(body)
      ?.tasks.map((line) => line.text)
      .join('\n') ?? '',
  );
}

export function withPlan(body: string, tasks: string): string {
  const section = planSection(body);
  if (section === undefined) {
    const kept = body.trimEnd();
    return `${kept === '' ? '' : `${kept}\n\n`}## Plan\n\n${tasks}`;
  }
  const [first, ...others] = section.tasks;
  if (first === undefined) {
    const start = section.heading.index + section.heading.length;
    const rest = body.slice(start).replace(/^(?:\r?\n)+/, '');
    return `${body.slice(0, start)}\n\n${tasks}${rest === '' ? '' : `\n\n${rest}`}`;
  }
  let edited = `${body.slice(0, first.index)}${tasks}`;
  let end = first.index + first.length;
  for (const line of others) {
    edited += body.slice(end, line.index).replace(/\r?\n$/, '');
    end = line.index + line.length;
  }
  return `${edited}${body.slice(end)}`;
}

export function withoutPlan(body: string): string {
  const section = planSection(body);
  const planned = new Set(
    section === undefined ? [] : [section.heading, ...section.tasks].map((line) => line.index),
  );
  let index = 0;
  return body
    .split('\n')
    .filter((line) => {
      const start = index;
      index += line.length + 1;
      return line.trim() !== '' && !planned.has(start);
    })
    .map((line) => line.trimEnd())
    .join('\n');
}
