import { writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { expect, test, type TestContext } from 'vitest';
import { must } from '../src/shared/exec.mts';
import { clones, git } from './clones.mts';
import { harness, type Plan } from './harness.mts';
import { useGit } from './real-git.mts';
import { tempDir } from './temp-dir.mts';

async function rewriteBaseWithoutLanded(other: string): Promise<void> {
  await git(other, 'fetch', '-q', 'origin');
  await git(other, 'reset', '-q', '--hard', 'origin/main~1');
  await writeFile(join(other, 'person.txt'), 'person\n');
  await git(other, 'add', '-A');
  await git(other, 'commit', '-q', '-m', 'rewrite base');
  await git(other, 'push', '-q', '--force', 'origin', 'main');
}

async function landUnderBaseChange(
  t: TestContext,
  afterPush: (other: string) => Promise<void>,
  plan: Plan = {},
) {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const target = await harness(t, { root: repo.root, ...plan });
  useGit(target, async () => undefined);
  const { ports } = target.context;
  const { pushToBase } = ports;
  ports.pushToBase = async (...args) => {
    const pushed = await pushToBase(...args);
    if (pushed.pushed) {
      await afterPush(other);
    }
    return pushed;
  };
  return { repo, other, target };
}

async function breakAncestryAfterMarker(
  t: TestContext,
  marker: string,
  failure: string,
): Promise<void> {
  const real = await must('sh', ['-c', 'command -v git']);
  const bin = await tempDir();
  await writeFile(
    join(bin, 'git'),
    `#!/bin/sh
if [ -f "${marker}" ]; then
  case " $* " in
    *" merge-base --is-ancestor "*) ${failure} ;;
  esac
fi
exec "${real}" "$@"
`,
    { mode: 0o755 },
  );
  const path = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${path}`;
  t.onTestFinished(() => {
    process.env.PATH = path;
  });
}

for (const [checks, condition] of [
  ['pass', 'whose landed checks pass'],
  ['none', 'whose landed commit has no checks'],
] as const) {
  test(`a user ${condition} while main no longer contains the landed commit gets the issue handed over, the run halted and status:done not set`, async (t) => {
    const { target } = await landUnderBaseChange(t, rewriteBaseWithoutLanded, {
      baseChecks: [checks],
    });

    const report = await target.run();

    expect(report.outcome).toBe('needs-human');
    expect(report.halt).toBe(true);
    expect(target.context.halted).toBe(true);
    expect(target.closed).toStrictEqual([]);
    expect(target.labels.at(-1)?.label).toBe('status:needs-human');
    expect(target.labels.map(({ label }) => label)).not.toContain('status:done');
    const state = await target.state();
    expect(state?.halted).toBe(true);
    expect(state?.landed).toHaveLength(1);
    const comment = target.comments.at(-1) ?? '';
    expect(comment).toContain('main');
    expect(comment).toMatch(/landed/i);
  });
}

test('a user whose landed checks pass while the git ancestry command fails gets the issue handed over with the unverified-base comment and the run halted', async (t) => {
  const marker = join(await tempDir(), 'landed');
  await breakAncestryAfterMarker(t, marker, 'echo "fatal: bad object" >&2; exit 128');
  const { target } = await landUnderBaseChange(
    t,
    async () => {
      await writeFile(marker, '');
    },
    { baseChecks: ['pass'] },
  );

  const report = await target.run();

  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBeTruthy();
  expect(report.halt).toBe(true);
  expect(target.context.halted).toBe(true);
  expect(target.closed).toStrictEqual([]);
  expect(target.labels.at(-1)?.label).toBe('status:needs-human');
  expect(target.labels.map(({ label }) => label)).not.toContain('status:done');
  const state = await target.state();
  expect(state?.halted).toBe(true);
  expect(state?.landed).toHaveLength(1);
  const comment = target.comments.at(-1) ?? '';
  expect(comment).toContain('main');
  expect(comment).toMatch(/landed/i);
  expect(comment).toMatch(/failed|unknown|cannot|unverified|nobody knows/i);
});
