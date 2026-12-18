import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseArgs } from '../src/shared/args.mts';
import { must } from '../src/shared/exec.mts';
import type { Fields } from '../src/shared/render.mts';
import { runRepo } from '../src/worker/run.mts';
import { onOff } from '../src/worker/switch.mts';
import { installGh } from './fake-gh.mts';
import { tempDir } from './temp-dir.mts';
import { COMMANDS, serveBase } from './helpers.mts';

async function startedSeverity(t: TestContext, argv: string[]): Promise<unknown> {
  const root = await tempDir();
  await must('git', ['init', '-q'], { cwd: root });
  await must('git', ['remote', 'add', 'origin', 'git@github.com:acme/severity.git'], {
    cwd: root,
  });
  await serveBase(root);
  await mkdir(join(root, '.next-issue'), { recursive: true });
  await writeFile(
    join(root, '.next-issue', 'config.json'),
    JSON.stringify({ commands: COMMANDS, huntSeverity: 'low' }),
  );
  await installGh(
    t,
    await tempDir(),
    `#!/bin/sh
case "$1 $2" in
  "repo view") echo '{"defaultBranchRef":{"name":"main"}}' ;;
  "issue list") echo '[]' ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`,
  );
  const records: Fields[] = [];
  const args = parseArgs(['start', '--watch', 'off', ...argv]);
  await runRepo(root, args, {
    interrupts: { afterIssue: () => false, afterRound: () => false, sleep: async () => false },
    watching: onOff(args.watch),
    onEvent: (record) => records.push(record),
  });
  return records.find((record) => record.kind === 'run.start')?.huntSeverity;
}

test('a user who starts a run with --hunt-severity high while huntSeverity is low gets a run that hunts at high', async (t) => {
  assert.equal(await startedSeverity(t, ['--hunt-severity', 'high']), 'high');
});

test('a user who starts a run with no --hunt-severity gets a run that hunts at the huntSeverity of the config', async (t) => {
  assert.equal(await startedSeverity(t, []), 'low');
});
