import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type TestContext } from 'vitest';
import { failedCiLogs, rerunFailedCi, waitForCiChecks } from '../src/worker/ci-checks.mts';
import type { Config } from '../src/shared/config.mts';
import { installGh } from './fake-gh.mts';
import { harness } from './harness.mts';
import { tempDir } from './temp-dir.mts';

type Attempt = {
  jobId: number;
  conclusion: 'failure' | 'cancelled';
  annotations: readonly string[];
  siblingAnnotations?: readonly string[];
};

const TIME_LIMIT = [
  'The job has exceeded the maximum execution time of 10m0s',
  'The operation was canceled.',
];
const PERSON_CANCEL = ['The run was canceled by @maintainer.', 'The operation was canceled.'];
const NEWER_PUSH_CANCEL = [
  'Canceling since a higher priority waiting request for ci-main exists',
  'The operation was canceled.',
];
const BROKEN_TEST = ['Process completed with exit code 1.'];
const FAIL_FAST_CANCEL = [
  'The strategy configuration was canceled because "check.linux" failed',
  'The operation was canceled.',
];
const OWN_WARNING = [
  'The last build exceeded the maximum execution time we aim for',
  ...PERSON_CANCEL,
];

async function writeAnnotations(dir: string, jobId: number, messages: readonly string[]) {
  await writeFile(
    join(dir, `annotations.${jobId}`),
    JSON.stringify(
      messages.map((message) => ({ path: '.github', annotation_level: 'failure', message })),
    ),
  );
}

async function writeAttempt(
  dir: string,
  number: number,
  { jobId, conclusion, annotations, siblingAnnotations }: Attempt,
): Promise<void> {
  const run = {
    id: 1,
    name: 'ci',
    status: 'completed',
    conclusion,
    run_attempt: number,
    event: 'push',
    head_branch: 'main',
  };
  const jobs = [
    { id: jobId, name: 'check', status: 'completed', conclusion },
    { id: jobId + 1, name: 'release', status: 'completed', conclusion: 'skipped' },
  ];
  if (siblingAnnotations !== undefined) {
    const id = jobId + 2;
    jobs.push({ id, name: 'check sibling', status: 'completed', conclusion: 'cancelled' });
    await writeAnnotations(dir, id, siblingAnnotations);
  }
  await writeFile(join(dir, `runs.${number}`), JSON.stringify({ workflow_runs: [run] }));
  await writeFile(join(dir, `jobs.${number}`), JSON.stringify({ jobs }));
  await writeAnnotations(dir, jobId, annotations);
  const log = `log start of job ${jobId}\n${'filler line\n'.repeat(100)}log end of job ${jobId}\n`;
  await writeFile(join(dir, `log.${jobId}`), log);
  if (conclusion === 'failure') {
    await writeFile(join(dir, `log-failed.${jobId}`), log);
  }
}

async function timeLimitHarness(
  t: TestContext,
  first: Attempt,
  second: Attempt,
  config: Partial<Config> = {},
) {
  const target = await harness(t, {
    config: { checkGraceSeconds: 0, checkIntervalSeconds: 1, logMaxChars: 200, ...config },
  });
  const dir = await tempDir();
  await writeAttempt(dir, 1, first);
  await writeAttempt(dir, 2, second);
  await installGh(
    t,
    dir,
    `#!/bin/sh
d="$(dirname "$0")"
attempt=1
[ -f "$d/reruns" ] && attempt=2
case "$*" in
  *"/actions/runs?head_sha=2&"*) cat "$d/runs.$attempt"; exit 0 ;;
  *"/actions/runs?head_sha="*) echo '{"workflow_runs":[]}'; exit 0 ;;
  *"/actions/runs/1/jobs?"*) cat "$d/jobs.$attempt"; exit 0 ;;
  *"/check-runs/"*"/annotations"*) id="$*"; id="\${id#*/check-runs/}"; id="\${id%%/*}"; cat "$d/annotations.$id" 2>/dev/null || echo '[]'; exit 0 ;;
  *"/commits/"*"/check-runs"*) echo '{"check_runs":[]}'; exit 0 ;;
  *"/commits/"*"/status"*) echo '{"statuses":[]}'; exit 0 ;;
esac
case "$1 $2 $3" in
  "run view --job")
    case "$*" in
      *--log-failed*) cat "$d/log-failed.$4" 2>/dev/null ;;
      *--log*) cat "$d/log.$4" ;;
    esac
    exit 0 ;;
  "run view 1") exit 0 ;;
  "run rerun 1") echo "$3" >> "$d/reruns"; exit 0 ;;
esac
echo "unexpected: $*" >&2
exit 1
`,
  );
  target.context.ports.waitForCiChecks = waitForCiChecks;
  target.context.ports.rerunFailedCi = rerunFailedCi;
  target.context.ports.failedCiLogs = failedCiLogs;
  return target;
}

function fixerPrompt(target: Awaited<ReturnType<typeof timeLimitHarness>>): string | undefined {
  return target.prompts.find((entry) => entry.role === 'fixer')?.prompt;
}

const TIMED_OUT = { jobId: 11, conclusion: 'cancelled', annotations: TIME_LIMIT } as const;
const TIMED_OUT_AGAIN = { ...TIMED_OUT, jobId: 21 };

for (const ignoredChecks of [[], ['release']]) {
  test(
    `a user with ignoredChecks ${JSON.stringify(ignoredChecks)} whose landed job exceeds its time limit gets the fixer with the time limit and the end of the job log, and the issue done`,
    { timeout: 60_000 },
    async (t) => {
      const target = await timeLimitHarness(t, TIMED_OUT, TIMED_OUT_AGAIN, { ignoredChecks });
      const report = await target.run();
      expect(report.reason).not.toBe('main checks cancelled');
      const prompt = fixerPrompt(target);
      expect(prompt).toMatch(/time limit|maximum execution time|timeout-minutes/i);
      expect(prompt).toMatch(/log end of job [12]1/);
      expect(prompt).not.toMatch(/log start of job/);
      expect([report.outcome, report.ciFixes]).toStrictEqual(['done', 1]);
      expect(target.closed).toStrictEqual([7]);
    },
  );
}

test(
  'a user whose rerun of a failed job on main exceeds the time limit gets the fixer with the log of the rerun job and the issue done',
  { timeout: 60_000 },
  async (t) => {
    const target = await timeLimitHarness(
      t,
      { jobId: 11, conclusion: 'failure', annotations: BROKEN_TEST },
      TIMED_OUT_AGAIN,
    );
    const report = await target.run();
    expect(report.reason).not.toBe('main checks cancelled');
    const prompt = fixerPrompt(target);
    expect(prompt).toMatch(/time limit|maximum execution time|timeout-minutes/i);
    expect(prompt).toMatch(/log end of job 21/);
    expect([report.outcome, report.ciFixes]).toStrictEqual(['done', 1]);
  },
);

test(
  'a user with no check fixes left whose landed job exceeds its time limit gets the issue handed over with check budget and the change reverted',
  { timeout: 60_000 },
  async (t) => {
    const target = await timeLimitHarness(t, TIMED_OUT, TIMED_OUT_AGAIN, { maxCiFixes: 0 });
    const report = await target.run();
    expect([report.outcome, report.reason]).toStrictEqual(['needs-human', 'check budget']);
    expect(fixerPrompt(target)).toBeUndefined();
    expect(target.reverts).not.toStrictEqual([]);
    expect(target.closed).toStrictEqual([]);
  },
);

test(
  'a user whose landed matrix job exceeds its time limit and cancels its sibling gets the fixer and the issue done',
  { timeout: 60_000 },
  async (t) => {
    const timedOut = { ...TIMED_OUT, siblingAnnotations: FAIL_FAST_CANCEL };
    const target = await timeLimitHarness(t, timedOut, { ...timedOut, jobId: 21 });
    const report = await target.run();
    expect(fixerPrompt(target)).toMatch(/log end of job [12]1/);
    expect([report.outcome, report.ciFixes]).toStrictEqual(['done', 1]);
  },
);

for (const [situation, job] of [
  ['a person cancels', { annotations: PERSON_CANCEL }],
  ['a newer push cancels', { annotations: NEWER_PUSH_CANCEL }],
  [
    'a person cancels after it warns about the maximum execution time',
    { annotations: OWN_WARNING },
  ],
  [
    'exceeds its time limit while a person cancels another job',
    { annotations: TIME_LIMIT, siblingAnnotations: PERSON_CANCEL },
  ],
] as const) {
  test(
    `a user whose landed job ${situation} gets the issue handed over with main checks cancelled, the base left unsettled and no fixer or revert`,
    { timeout: 60_000 },
    async (t) => {
      const cancelled = { jobId: 11, conclusion: 'cancelled', ...job } as const;
      const target = await timeLimitHarness(t, cancelled, { ...cancelled, jobId: 21 });
      const report = await target.run();
      expect([report.outcome, report.reason]).toStrictEqual([
        'needs-human',
        'main checks cancelled',
      ]);
      expect(report.halt).toBe(undefined);
      expect(fixerPrompt(target)).toBeUndefined();
      expect(target.reverts).toStrictEqual([]);
      expect(target.closed).toStrictEqual([]);
    },
  );
}
