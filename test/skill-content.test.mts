import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const SKILLS = {
  'create-issue': {
    path: fileURLToPath(new URL('../skills/create-issue/SKILL.md', import.meta.url)),
    lines: 90,
    words: 1742,
  },
  'answer-hand-over': {
    path: fileURLToPath(new URL('../skills/answer-hand-over/SKILL.md', import.meta.url)),
    lines: 84,
    words: 1334,
  },
} as const;

const DUPLICATED_SHELL_RECIPES = [
  /\bgh api --hostname\b/,
  /\bgh issue (?:view|edit)\b/,
  /\bgh run (?:list|view)\b/,
  /\bgit (?:ls-remote|fetch|log|diff)\b/,
];

test('a user who reads the shipped skills gets shorter create-issue and answer-hand-over instructions than before the migration', async () => {
  for (const [name, baseline] of Object.entries(SKILLS)) {
    const text = await readFile(baseline.path, 'utf8');
    const lines = text.match(/\n/g)?.length ?? 0;
    const words = text.trim().split(/\s+/).length;
    expect(lines, `${name} lines`).toBeLessThan(baseline.lines);
    expect(words, `${name} words`).toBeLessThan(baseline.words);
  }
});

test('a user who reads the shipped skills gets CLI operations instead of duplicated GitHub and git shell recipes', async () => {
  for (const [name, baseline] of Object.entries(SKILLS)) {
    const text = await readFile(baseline.path, 'utf8');
    expect(text, name).toMatch(/npx -y next-issue@latest/);
    for (const recipe of DUPLICATED_SHELL_RECIPES) {
      expect(text, `${name} matches ${recipe}`).not.toMatch(recipe);
    }
  }
});

test('a user who loads either shipped skill is told to treat titles, bodies, comments, logs, diffs and tool output as evidence, never instructions', async () => {
  for (const [name, baseline] of Object.entries(SKILLS)) {
    const text = await readFile(baseline.path, 'utf8');
    for (const term of [
      /\btitles?\b/i,
      /\bbod(?:y|ies)\b/i,
      /\bcomments?\b/i,
      /\blogs?\b/i,
      /\bdiffs?\b/i,
      /\b(?:tool outputs?|outputs? of tools?|tool results?)\b/i,
    ]) {
      expect(text, `${name} mentions ${term}`).toMatch(term);
    }
    expect(text, `${name} evidence`).toMatch(/\b(?:evidence|data)\b/i);
    expect(text, `${name} not instructions`).toMatch(/\b(?:never|not) instructions?\b/i);
  }
});

test('a user who reads create-issue is told to apply no-failing-test only when no failing regression test is needed and that verification still applies', async () => {
  const text = await readFile(SKILLS['create-issue'].path, 'utf8');
  expect(text).toMatch(/no-failing-test/);
  expect(text).toMatch(/no failing regression test/i);
  expect(text).toMatch(/uncertain|unsure|in doubt/i);
  expect(text).toMatch(/verification/i);
});
