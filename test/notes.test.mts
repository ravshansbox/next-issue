import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { hunt } from '../src/worker/hunt.mts';
import { changes, harness, APPROVE, roles } from './harness.mts';

async function writeNotes(root: string, text: string): Promise<string> {
  const dir = join(root, '.next-issue');
  await mkdir(dir, { recursive: true });
  const path = join(dir, 'notes.md');
  await writeFile(path, text);
  return path;
}

test('every agent gets the shared notes of the repository in its prompt', async (t) => {
  const target = await harness(t, { verdicts: [changes('Rename it.'), APPROVE] });
  await writeNotes(target.context.repo.root, 'Run the tests with npm test.');
  await target.run();
  assert.deepEqual(roles(target), ['implementer', 'reviewer', 'fixer', 'reviewer']);
  for (const entry of target.prompts) {
    assert.match(entry.prompt, /## Shared notes\n[\s\S]*Run the tests with npm test\./);
  }
});

test('the implementer and the fixer are told where to add a short note and to keep only what still holds', async (t) => {
  const target = await harness(t, { verdicts: [changes('Rename it.'), APPROVE] });
  const path = await writeNotes(target.context.repo.root, 'Run the tests with npm test.');
  await target.run();
  for (const entry of target.prompts) {
    const told = entry.prompt.includes(`add a short note to ${path}`);
    assert.equal(told, entry.role !== 'reviewer', entry.role);
    assert.equal(/keep only what still holds/.test(entry.prompt), entry.role !== 'reviewer');
  }
});

test('a hunter gets the shared notes of the repository in its prompt and is not told to add a note', async (t) => {
  const target = await harness(t);
  const path = await writeNotes(target.context.repo.root, 'Run the tests with npm test.');
  await hunt(target.context, 1);
  const prompt = target.prompts[0]!.prompt;
  assert.match(prompt, /## Shared notes\n[\s\S]*Run the tests with npm test\./);
  assert.equal(prompt.includes(`add a short note to ${path}`), false);
  assert.doesNotMatch(prompt, /keep only what still holds/);
});

test('a hunter gets no shared notes and no mention of the notes file when the repository has no notes file', async (t) => {
  const target = await harness(t);
  await hunt(target.context, 1);
  assert.doesNotMatch(target.prompts[0]!.prompt, /Shared notes|notes\.md/);
});

test('an agent gets no shared notes when the repository has no notes file', async (t) => {
  const target = await harness(t);
  await target.run();
  const [implementer, reviewer] = target.prompts;
  assert.doesNotMatch(implementer!.prompt, /Shared notes/);
  assert.match(implementer!.prompt, /add a short note to .*notes\.md/);
  assert.doesNotMatch(reviewer!.prompt, /Shared notes|notes\.md/);
});

const OLD_NOTE = '- The old note is about the first thing.';
const MIDDLE_NOTE = '- The middle note is about the second thing.';
const NEW_NOTE = '- The new note is about the third thing.';
const LONG_NOTES = `${OLD_NOTE}\n${MIDDLE_NOTE}\n${NEW_NOTE}\n`;
const CUT_INSIDE_MIDDLE_NOTE = NEW_NOTE.length + 12;

function sharedNotes(prompt: string): string {
  return /## Shared notes\n[\s\S]*?\n\n([\s\S]*?)(?:\n\n|$)/.exec(prompt)?.[1] ?? '';
}

test('every agent gets the whole notes file and no word of a cap when the file is exactly as long as notesMaxChars', async (t) => {
  const target = await harness(t, {
    config: { notesMaxChars: LONG_NOTES.length },
    verdicts: [changes('Rename it.'), APPROVE],
  });
  const path = await writeNotes(target.context.repo.root, LONG_NOTES);
  await target.run();
  await hunt(target.context, 1);
  assert.deepEqual(roles(target), ['implementer', 'reviewer', 'fixer', 'reviewer', 'hunter']);
  for (const entry of target.prompts) {
    assert.equal(sharedNotes(entry.prompt), LONG_NOTES.trim(), entry.role);
    assert.doesNotMatch(entry.prompt, /longer than|only its end is shown|[Ss]horten/, entry.role);
  }
  assert.equal(await readFile(path, 'utf8'), LONG_NOTES);
});

test('every agent gets the whole notes file and no word of a cap when the file is as long as notesMaxChars once white space at its end is left out', async (t) => {
  const target = await harness(t, {
    config: { notesMaxChars: LONG_NOTES.trimEnd().length },
    verdicts: [changes('Rename it.'), APPROVE],
  });
  await writeNotes(target.context.repo.root, `${LONG_NOTES}\n  \n`);
  await target.run();
  await hunt(target.context, 1);
  assert.deepEqual(roles(target), ['implementer', 'reviewer', 'fixer', 'reviewer', 'hunter']);
  for (const entry of target.prompts) {
    assert.equal(sharedNotes(entry.prompt), LONG_NOTES.trim(), entry.role);
    assert.doesNotMatch(entry.prompt, /longer than|only its end is shown|[Ss]horten/, entry.role);
  }
});

test('the implementer gets only the end of the notes, the line that says so and the request to shorten them when the file is one character longer than notesMaxChars once white space at its end is left out', async (t) => {
  const maxChars = LONG_NOTES.trimEnd().length - 1;
  const target = await harness(t, { config: { notesMaxChars: maxChars } });
  const path = await writeNotes(target.context.repo.root, LONG_NOTES);
  await target.run();
  const prompt = target.prompts[0]!.prompt;
  assert.equal(sharedNotes(prompt), `${MIDDLE_NOTE}\n${NEW_NOTE}`);
  assert.ok(
    prompt.includes(
      `The notes file is longer than ${maxChars} characters, so only its end is shown.`,
    ),
  );
  assert.ok(prompt.includes(`shorten ${path} to at most ${maxChars} characters`));
});

test('every agent gets only the end of a notes file longer than notesMaxChars, from the start of a line, and a line that says so', async (t) => {
  const target = await harness(t, {
    config: { notesMaxChars: CUT_INSIDE_MIDDLE_NOTE },
    verdicts: [changes('Rename it.'), APPROVE],
  });
  const path = await writeNotes(target.context.repo.root, LONG_NOTES);
  await target.run();
  await hunt(target.context, 1);
  assert.deepEqual(roles(target), ['implementer', 'reviewer', 'fixer', 'reviewer', 'hunter']);
  for (const entry of target.prompts) {
    assert.equal(sharedNotes(entry.prompt), NEW_NOTE, entry.role);
    assert.doesNotMatch(entry.prompt, /first thing|second thing/, entry.role);
    assert.ok(
      entry.prompt.includes(
        `The notes file is longer than ${CUT_INSIDE_MIDDLE_NOTE} characters, so only its end is shown.`,
      ),
      entry.role,
    );
  }
  assert.equal(await readFile(path, 'utf8'), LONG_NOTES);
});

test('the implementer and the fixer are told to shorten a notes file longer than notesMaxChars, and the reviewer and the hunter are not', async (t) => {
  const target = await harness(t, {
    config: { notesMaxChars: CUT_INSIDE_MIDDLE_NOTE },
    verdicts: [changes('Rename it.'), APPROVE],
  });
  const path = await writeNotes(target.context.repo.root, LONG_NOTES);
  await target.run();
  await hunt(target.context, 1);
  for (const entry of target.prompts) {
    const told = entry.prompt.includes(
      `shorten ${path} to at most ${CUT_INSIDE_MIDDLE_NOTE} characters: keep only what still holds`,
    );
    assert.equal(told, entry.role === 'implementer' || entry.role === 'fixer', entry.role);
    assert.equal(/[Ss]horten/.test(entry.prompt), told, entry.role);
  }
});

test('an agent gets the whole of the kept end when the cut of a longer notes file falls at the start of a line', async (t) => {
  const lastTwoNotes = `${MIDDLE_NOTE}\n${NEW_NOTE}`;
  const target = await harness(t, { config: { notesMaxChars: lastTwoNotes.length } });
  await writeNotes(target.context.repo.root, LONG_NOTES);
  await target.run();
  assert.equal(sharedNotes(target.prompts[0]!.prompt), lastTwoNotes);
});

test('every agent gets the end of the notes and the line that says the file is longer when the last notesMaxChars characters of the file are white space', async (t) => {
  const target = await harness(t, {
    config: { notesMaxChars: 1 },
    verdicts: [changes('Rename it.'), APPROVE],
  });
  await writeNotes(target.context.repo.root, LONG_NOTES);
  await target.run();
  await hunt(target.context, 1);
  assert.deepEqual(roles(target), ['implementer', 'reviewer', 'fixer', 'reviewer', 'hunter']);
  for (const entry of target.prompts) {
    assert.equal(sharedNotes(entry.prompt), '.', entry.role);
    assert.ok(
      entry.prompt.includes(
        'The notes file is longer than 1 characters, so only its end is shown.',
      ),
      entry.role,
    );
  }
});

test('an agent gets the end of the last line when that line alone is longer than notesMaxChars', async (t) => {
  const target = await harness(t, { config: { notesMaxChars: 13 } });
  await writeNotes(target.context.repo.root, LONG_NOTES);
  await target.run();
  assert.equal(sharedNotes(target.prompts[0]!.prompt), 'third thing.');
});
