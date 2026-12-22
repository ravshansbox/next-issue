import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type TestContext } from 'vitest';
import { parseArgs } from '../src/shared/args.mts';
import { must } from '../src/shared/exec.mts';
import type { Fields } from '../src/shared/render.mts';
import { runRepo } from '../src/worker/run.mts';
import { onOff } from '../src/worker/switch.mts';
import { installGh } from './fake-gh.mts';
import { tempDir } from './temp-dir.mts';
import { COMMANDS, serveBase } from './helpers.mts';

async function startRun(t: TestContext, commands: Record<string, string>): Promise<Fields[]> {
  const root = await tempDir();
  await must('git', ['init', '-q'], { cwd: root });
  await must('git', ['remote', 'add', 'origin', 'git@github.com:acme/fallback.git'], {
    cwd: root,
  });
  await serveBase(root);
  await mkdir(join(root, '.next-issue'), { recursive: true });
  await writeFile(join(root, '.next-issue', 'config.json'), JSON.stringify({ commands }));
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
  await runRepo(root, parseArgs(['start', '--watch', 'off']), {
    interrupts: { afterIssue: () => false, afterRound: () => false, sleep: async () => false },
    watching: onOff(false),
    onEvent: (record) => {
      records.push(record);
    },
  });
  return records;
}

test('a user who starts a run without commands.testChanged sees no full-suite fallback recorded in the run log', async (t) => {
  const records = await startRun(t, COMMANDS);
  expect(records.some((record) => record.kind === 'run.start')).toBeTruthy();
  expect(records.some((record) => record.kind === 'test.fallback')).toBe(false);
  expect(JSON.stringify(records)).not.toMatch(/falling back|full test suite/i);
});

test('a user who starts a run with commands.testChanged sees no fallback recorded in the run log', async (t) => {
  const records = await startRun(t, { ...COMMANDS, testChanged: 'vitest --changed' });
  expect(records.some((record) => record.kind === 'run.start')).toBeTruthy();
  expect(records.some((record) => record.kind === 'test.fallback')).toBe(false);
});
