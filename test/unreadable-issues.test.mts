import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, type TestContext } from 'vitest';
import { parseArgs } from '../src/shared/args.mts';
import { must } from '../src/shared/exec.mts';
import { setRetrySleep } from '../src/shared/gh.mts';
import type { Fields } from '../src/shared/render.mts';
import { runsDir } from '../src/shared/state.mts';
import { onOff } from '../src/worker/switch.mts';
import { applyEvent, startProgress } from '../src/worker/progress.mts';
import { runRepo } from '../src/worker/run.mts';
import { fakeClock } from './fake-clock.mts';
import { installGh } from './fake-gh.mts';
import { tempDir } from './temp-dir.mts';
import { writeConfig, serveBase } from './helpers.mts';

beforeEach(() => setRetrySleep(fakeClock().sleep));
afterEach(() => setRetrySleep());

const listed = JSON.stringify([
  {
    number: 5,
    title: 'Blocked',
    body: '',
    createdAt: '2026-01-01T00:00:00Z',
    labels: [{ name: 'status:todo' }, { name: 'status:blocked' }],
  },
]);

async function runWithFailedRead(
  t: TestContext,
  watch: 'on' | 'off',
): Promise<{ code: number; waits: number; records: Fields[]; events: Fields[] }> {
  const root = await tempDir();
  await must('git', ['init', '-q'], { cwd: root });
  await writeConfig(root);
  await must('git', ['remote', 'add', 'origin', 'git@github.com:acme/unreadable.git'], {
    cwd: root,
  });
  await serveBase(root);
  const failedReads = join(await tempDir(), 'failed-reads');
  await installGh(
    t,
    await tempDir(),
    `#!/bin/sh
case "$1 $2" in
  "repo view") echo '{"defaultBranchRef":{"name":"main"}}' ;;
  "issue list")
    if [ "$(cat '${failedReads}' 2>/dev/null | wc -l)" -lt 3 ]; then
      echo failed >> '${failedReads}'
      echo 'error connecting to api.github.com' >&2
      exit 1
    fi
    echo '${listed}' ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`,
  );
  let waits = 0;
  const events: Fields[] = [];
  const code = await runRepo(root, parseArgs(['start', '--watch', watch]), {
    interrupts: {
      afterIssue: () => false,
      afterRound: () => false,
      sleep: async () => (waits += 1) < 2,
    },
    watching: onOff(watch === 'on'),
    output: () => undefined,
    onEvent: (record) => events.push(record),
  });
  const log = (await readdir(runsDir(root))).find((name) => name.endsWith('.jsonl'))!;
  const records = (await readFile(join(runsDir(root), log), 'utf8'))
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line) as Fields);
  return { code, waits, records, events };
}

test('a user whose watching run cannot read the open issues sees the run log the error, wait and claim the issue on the next read', async (t) => {
  const { code, waits, records } = await runWithFailedRead(t, 'on');
  const kinds = records.map((record) => record.kind);
  const unreadable = records.find((record) => record.kind === 'issues.unreadable')!;
  expect(unreadable).toBeTruthy();
  expect(String(unreadable.error)).toMatch(/error connecting to api\.github\.com/);
  expect(kinds.includes('issues.fail')).toBe(false);
  expect(kinds.indexOf('watch.wait') > kinds.indexOf('issues.unreadable')).toBeTruthy();
  expect(
    records.some((record) => record.kind === 'issue.skip' && record.issue === 5),
    'issue 5 claimed after the failed read',
  ).toBeTruthy();
  expect(waits).toBe(2);
  expect(code).toBe(0);
});

test('a worker client whose watching run cannot read the open issues sees the run status stay running', async (t) => {
  const { events } = await runWithFailedRead(t, 'on');
  const progress = events.reduce(applyEvent, startProgress());
  expect(progress.status).toBe('running');
  expect(progress.error).toBe(undefined);
});

test('a user whose run with --watch off cannot read the open issues sees the run end with issues.fail and exit code 1', async (t) => {
  const { code, waits, records } = await runWithFailedRead(t, 'off');
  const failure = records.find((record) => record.kind === 'issues.fail')!;
  expect(failure).toBeTruthy();
  expect(String(failure.error)).toMatch(/error connecting to api\.github\.com/);
  expect(waits).toBe(0);
  expect(code).toBe(1);
});
