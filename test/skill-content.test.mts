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

const SET_UP_REPOSITORY = fileURLToPath(
  new URL('../skills/set-up-repository/SKILL.md', import.meta.url),
);

test('a user who asks an agent to set up a repository or add missing commands gets set-up-repository matched by its description', async () => {
  const text = await readFile(SET_UP_REPOSITORY, 'utf8');
  const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1] ?? '';
  expect(frontmatter).toMatch(/^name: set-up-repository$/m);
  const description = /^description: (.+)$/m.exec(frontmatter)?.[1] ?? '';
  expect(description).toMatch(/\bset(?:ting)? up\b[\s\S]*\brepository\b/i);
  expect(description).toMatch(/\bnext-issue\b/);
  expect(description).toMatch(/\bmissing\b[\s\S]*\bcommands?\b/i);
});

test('a user who reads set-up-repository is not told that a fixed language tool is mandatory', async () => {
  const text = await readFile(SET_UP_REPOSITORY, 'utf8');
  expect(text).not.toMatch(
    /\b(?:must|always) (?:use|install|add|choose) `?(?:prettier|eslint|oxlint|oxfmt|biome|tsc|typescript|jest|vitest|ruff|black|mypy|pytest|rustfmt|clippy|gofmt|rubocop|rspec)\b/i,
  );
});

test('a user who reads set-up-repository is not told to recommend or set a model', async () => {
  const text = await readFile(SET_UP_REPOSITORY, 'utf8');
  expect(text).not.toMatch(/\bmodels?\b/i);
});

test('a user who reads create-issue is told to apply no-failing-test only when no failing regression test is needed and that verification still applies', async () => {
  const text = await readFile(SKILLS['create-issue'].path, 'utf8');
  expect(text).toMatch(/no-failing-test/);
  expect(text).toMatch(/no failing regression test/i);
  expect(text).toMatch(/uncertain|unsure|in doubt/i);
  expect(text).toMatch(/verification/i);
});

test('a user who answers a batch of hand-overs is told to report each retry before moving to the next issue', async () => {
  const text = await readFile(SKILLS['answer-hand-over'].path, 'utf8');
  expect(text).toMatch(/go through steps 3 to 9, then step 10/);
});

test('a user who reads answer-hand-over is told to check the worker state after a successful retry and ask once before starting a run', async () => {
  const text = await readFile(SKILLS['answer-hand-over'].path, 'utf8');
  expect(text).toMatch(/Poke the worker\?/);
  expect(text).toMatch(/Start the worker\?/);
  expect(text).toMatch(
    /(?:worker(?:'s|’s)? state|state of the worker|worker status|status command)/i,
  );
  expect(text).toMatch(
    /(?:stopping|stop scheduled|upgrade scheduled)[\s\S]{0,400}(?:next run|wait)/i,
  );
  expect(text).toMatch(
    /(?:no successful retr|without (?:a )?successful retr|only give-up|give-up only|no retry|no issue (?:was |is )?retried)[\s\S]{0,320}(?:neither|no question|ask nothing|do not ask|don't ask|do not start|no start)/i,
  );
});
