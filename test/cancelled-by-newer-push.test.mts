import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type TestContext } from 'vitest';
import { waitForCiChecks } from '../src/worker/ci-checks.mts';
import { isOnBase } from '../src/shared/git.mts';
import { clones, git } from './clones.mts';
import { installGh } from './fake-gh.mts';
import { type Harness, harness, ISSUE, roles } from './harness.mts';
import { pushBase, remoteMain, useGit } from './real-git.mts';
import { tempDir } from './temp-dir.mts';

const CONFIG = { checkGraceSeconds: 0, checkIntervalSeconds: 1 };

async function cancellingCi(t: TestContext, remote: string, other: string) {
  const dir = await tempDir();
  await installGh(
    t,
    dir,
    `d="$(dirname "$0")"
other() { git -C "${other}" -c user.name=t -c user.email=t@t "$@" >&2; }
case "$*" in
  *"actions/runs?head_sha="*)
    sha="\${5#*head_sha=}"; sha="\${sha%%&*}"
    if [ "$(git -C "${remote}" rev-parse main)" = "$sha" ] && [ -f "$d/push-again" ]; then
      rm "$d/push-again"
      other fetch -q origin && other reset -q --hard origin/main &&
        other commit -q --allow-empty -m again && other push -q origin main || exit 1
    fi
    conclusion=cancelled
    if [ "$(git -C "${remote}" rev-parse main)" = "$sha" ]; then
      conclusion=success
      [ -f "$d/newest" ] && conclusion="$(cat "$d/newest")"
    fi
    if [ "$conclusion" = none ]; then
      echo '{"workflow_runs":[]}'
    else
      echo '{"workflow_runs":[{"id":1,"name":"ci","status":"completed","conclusion":"'$conclusion'","run_attempt":1,"event":"push","head_branch":"main"}]}'
    fi ;;
  *"/check-runs?"*) echo '{"check_runs":[]}' ;;
  *"/status?"*) echo '{"statuses":[]}' ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`,
  );
  return { newest: join(dir, 'newest'), pushAgain: join(dir, 'push-again') };
}

function useRealBase(target: Harness): void {
  useGit(target, async () => undefined);
  Object.assign(target.context.ports, { isOnBase, waitForCiChecks });
}

async function landUnderAPush(t: TestContext) {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const ci = await cancellingCi(t, join(repo.root, '..', 'remote.git'), other);
  const target = await harness(t, { root: repo.root, config: CONFIG });
  useRealBase(target);
  const { ports } = target.context;
  const { pushToBase } = ports;
  ports.pushToBase = async (...args) => {
    const pushed = await pushToBase(...args);
    await pushBase(other, { 'person.txt': 'person\n' });
    return pushed;
  };
  return { repo, other, ci, target };
}

test('a user who pushes to main while the checks of a landed issue run, so that GitHub cancels them, gets the issue closed once the checks of the newer push pass', async (t) => {
  const { target } = await landUnderAPush(t);

  const report = await target.run();

  expect([report.outcome, report.reason]).toStrictEqual(['done', undefined]);
  expect(report.halt).toBe(undefined);
  expect(target.closed).toStrictEqual([7]);
  expect(target.labels.at(-1)!.label).toBe('status:done');
});

test('a user who pushes to main again while the checks of the newer push run gets the issue closed once the checks of the newest push pass', async (t) => {
  const { ci, target } = await landUnderAPush(t);
  await writeFile(ci.pushAgain, '');

  const report = await target.run();

  expect([report.outcome, report.reason]).toStrictEqual(['done', undefined]);
  expect(target.closed).toStrictEqual([7]);
});

for (const [newer, conclusion] of [
  ['fails its checks', 'failure'],
  ['has no checks', 'none'],
] as const) {
  test(`a user whose landed checks are cancelled by a newer push that ${newer} gets the issue handed over and the run halted, with no revert`, async (t) => {
    const { other, ci, target } = await landUnderAPush(t);
    await writeFile(ci.newest, conclusion);

    const report = await target.run();

    expect([report.outcome, report.reason]).toStrictEqual(['needs-human', 'main checks cancelled']);
    expect(report.halt).toBe(true);
    expect(target.closed).toStrictEqual([]);
    expect(roles(target)).not.toContain('fixer');
    expect(await git(other, 'show', `${await remoteMain(other)}:implementer.txt`)).toBe(
      'implementer',
    );
  });
}

test('a user who retries an issue whose checks a newer push cancelled gets it closed when main passes', async (t) => {
  const { repo, other, ci, target } = await landUnderAPush(t);
  await writeFile(ci.newest, 'cancelled');
  expect((await target.run()).reason).toBe('main checks cancelled');
  await rm(ci.newest);
  await pushBase(other, { 'person.txt': 'again\n' });

  const retried = await harness(t, {
    root: repo.root,
    config: CONFIG,
    issue: { ...ISSUE, labels: [] },
  });
  useRealBase(retried);
  const report = await retried.run();

  expect([report.outcome, report.reason]).toStrictEqual(['done', undefined]);
  expect(retried.closed).toStrictEqual([7]);
  expect((await retried.state())?.halted).toBe(undefined);
});
