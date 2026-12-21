import { readFile } from 'node:fs/promises';
import { expect, test } from 'vitest';
import { fileURLToPath } from 'node:url';

const SKILL = fileURLToPath(new URL('../skills/create-issue/SKILL.md', import.meta.url));

test('the create-issue skill sets each new issue status to Todo on the host of the remote', async () => {
  const skill = await readFile(SKILL, 'utf8');
  expect(skill).toMatch(/gh api .*-X PATCH repos\/<owner>\/<name>\/issues\/<n> -f status=Todo/);
  expect(skill).toMatch(/--hostname <host>/);
  expect(skill).toMatch(/not `github\.com`/);
});

test('the create-issue skill goes on when the status call fails', async () => {
  const skill = await readFile(SKILL, 'utf8');
  expect(skill).toMatch(/[Ff]ailed status call does not stop/);
});
