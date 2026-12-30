import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type TestContext } from 'vitest';
import { clones, git } from './clones.mts';
import { harness } from './harness.mts';
import { remoteMain, useGit } from './real-git.mts';

const SIGN_OFF = 'Signed-off-by: Developer <developer@example.com>';

async function signOffRepository(t: TestContext, prepare: string, validate = '') {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 'Developer');
  await git(repo.root, 'config', 'user.email', 'developer@example.com');
  const hooks = join(repo.root, '.git', 'hooks');
  await writeFile(join(hooks, 'prepare-commit-msg'), `#!/bin/sh\n${prepare}\n`, { mode: 0o755 });
  await writeFile(
    join(hooks, 'commit-msg'),
    `#!/bin/sh\ngrep -Fxq '${SIGN_OFF}' "$1" || exit 1\n${validate}\n`,
    {
      mode: 0o755,
    },
  );
  const target = await harness(t, {
    root: repo.root,
    implementerText: ['commit: fix: correct the flag'],
  });
  useGit(target, async () => undefined);
  const landedMessage = async (format: string) =>
    git(other, 'show', '-s', `--format=${format}`, await remoteMain(other));
  return { target, landedMessage };
}

test('a user whose Git hooks add and require a sign-off sees it on the landed commit', async (t) => {
  const { target, landedMessage } = await signOffRepository(
    t,
    `git interpret-trailers --in-place --trailer '${SIGN_OFF}' "$1"`,
  );

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(await landedMessage('%B')).toBe(`fix: correct the flag (#7)\n\n${SIGN_OFF}`);
});

test('a user whose hook adds a sign-off, a closing trailer and a skip instruction lands only the sign-off', async (t) => {
  const { target, landedMessage } = await signOffRepository(
    t,
    `printf '\\n[skip ci]\\n' >> "$1"\ngit interpret-trailers --in-place --trailer '${SIGN_OFF}' --trailer 'Fixes: #7' "$1"`,
  );

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(await landedMessage('%s')).toBe('fix: correct the flag (#7)');
  expect(await landedMessage('%(trailers:only)')).toBe(SIGN_OFF);
  expect(await landedMessage('%B')).not.toMatch(/\bfix(?:es|ed)?\b:?\s+#\d|\[skip ci\]/i);
});

test('a user whose commit-msg hook adds nested closing references and skip instructions lands neither', async (t) => {
  const { target, landedMessage } = await signOffRepository(
    t,
    `git interpret-trailers --in-place --trailer '${SIGN_OFF}' "$1"`,
    `printf '\\nNote [skip ci, fixes #7]\\nfixes fixes #7 #7\\nskip-checks: true Fixes #7\\n' >> "$1"`,
  );

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  const message = await landedMessage('%B');
  expect(message).toContain(SIGN_OFF);
  expect(message).not.toMatch(/\bfix(?:es|ed)?\b:?\s+#\d|\[skip ci|skip-checks/i);
});

test('a user whose hook replaces the subject with a closing reference lands the original subject and the sign-off trailer', async (t) => {
  const { target, landedMessage } = await signOffRepository(
    t,
    `printf 'Fixes #7\\n' > "$1"\ngit interpret-trailers --in-place --trailer '${SIGN_OFF}' "$1"`,
  );

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(await landedMessage('%s')).toBe('fix: correct the flag (#7)');
  expect(await landedMessage('%(trailers:only)')).toBe(SIGN_OFF);
});
