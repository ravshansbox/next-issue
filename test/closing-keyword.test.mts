import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { clones, git } from './clones.mts';
import { harness } from './harness.mts';
import { remoteMain, useGit } from './real-git.mts';

const CLOSING = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?\s+#\d/i;

for (const location of ['subject', 'body']) {
  test(`a user whose hook adds a closing reference to the ${location} gets a one-line landed message and a hand-over on cancelled CI`, async (t) => {
    const { repo, other } = await clones();
    await git(repo.root, 'config', 'user.name', 't');
    await git(repo.root, 'config', 'user.email', 't@t');
    const edit =
      location === 'subject'
        ? 'printf "Fixes #%s: " "$issue"; cat "$1"'
        : 'cat "$1"; printf "\\nFixes #%s\\n" "$issue"';
    await writeFile(
      join(repo.root, '.git', 'hooks', 'prepare-commit-msg'),
      `#!/bin/sh\nissue=$(git branch --show-current)\n(${edit}) > "$1.new" && mv "$1.new" "$1"\n`,
      { mode: 0o755 },
    );
    const target = await harness(t, { root: repo.root, baseChecks: ['cancelled'] });
    useGit(target, async () => undefined);

    assert.equal((await target.run()).reason, 'main checks cancelled');
    const landed = await remoteMain(other);
    const message = await git(other, 'show', '-s', '--format=%B', landed);
    assert.doesNotMatch(message, CLOSING);
    assert.equal(message, 'fix: work on #7 (#7)');
  });
}

test('an implementer whose subject closes the issue lands a commit that closes no issue', async (t) => {
  const target = await harness(t, { implementerText: ['commit: fix: x (closes #7)'] });
  const report = await target.run();
  assert.equal(report.outcome, 'done');
  assert.ok(target.messages.length > 0);
  for (const message of target.messages) {
    assert.doesNotMatch(message, CLOSING);
  }
  assert.match(target.messages.at(-1)!, /^fix: x \(#7\)$/);
});

test('an implementer whose subject has letters right after an issue number lands the subject unchanged', async (t) => {
  const target = await harness(t, { implementerText: ['commit: fix: resolve #1password sync'] });
  const report = await target.run();
  assert.equal(report.outcome, 'done');
  assert.match(target.messages.at(-1)!, /^fix: resolve #1password sync \(#7\)$/);
});
