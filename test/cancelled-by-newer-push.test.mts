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
    [ -f "$d/older" ] && conclusion="$(cat "$d/older")"
    if [ "$(git -C "${remote}" rev-parse main)" = "$sha" ]; then
      conclusion=success
      [ -f "$d/newest" ] && conclusion="$(cat "$d/newest")"
    fi
    if [ "$conclusion" = none ]; then
      echo '{"workflow_runs":[]}'
    else
      echo '{"workflow_runs":[{"id":1,"name":"ci","status":"completed","conclusion":"'$conclusion'","run_attempt":1,"event":"push","head_branch":"main"}]}'
    fi ;;
  *"/jobs?"*) echo '{"jobs":[]}' ;;
  *"/check-runs?"*) echo '{"check_runs":[]}' ;;
  *"/status?"*) echo '{"statuses":[]}' ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`,
  );
  return {
    older: join(dir, 'older'),
    newest: join(dir, 'newest'),
    pushAgain: join(dir, 'push-again'),
  };
}

function useRealBase(target: Harness): void {
  useGit(target, async () => undefined);
  Object.assign(target.context.ports, { isOnBase, waitForCiChecks });
}

async function pushByPerson(other: string): Promise<void> {
  await pushBase(other, { 'person.txt': 'person\n' });
}

async function revertByPerson(other: string): Promise<void> {
  await git(other, 'fetch', '-q', 'origin');
  await git(other, 'reset', '-q', '--hard', 'origin/main');
  await git(other, 'revert', '--no-edit', 'HEAD');
  await git(other, 'push', '-q', 'origin', 'main');
}

async function revertAndEditByPerson(other: string): Promise<void> {
  await revertByPerson(other);
  await pushBase(other, { 'implementer.txt': 'person\n' });
}

async function landUnderAPush(t: TestContext, push = pushByPerson) {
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
    await push(other);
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

for (const [edit, push] of [
  ['', revertByPerson],
  [' and then edits the same lines', revertAndEditByPerson],
] as const) {
  test(`a user who reverts a landed change on main${edit} while its checks run, so that GitHub cancels them and passes the checks of the newer push, finds the issue open with the revert named and the run not halted`, async (t) => {
    const { other, target } = await landUnderAPush(t, push);

    const report = await target.run();

    expect([report.outcome, report.reason]).toStrictEqual(['needs-human', 'change reverted']);
    expect(report.halt).toBe(undefined);
    expect(target.closed).toStrictEqual([]);
    expect(target.labels.map(({ label }) => label)).not.toContain('status:done');
    expect(target.comments.at(-1)).toContain('The change was reverted on main');
    expect((await target.state())?.landed).toBe(undefined);
    expect(await git(other, 'log', '--format=%s', await remoteMain(other))).toContain(
      'Revert "fix: work on #7 (#7)"',
    );
  });
}

test('a user who retries an issue whose landed change they reverted gets the change landed again and the issue closed', async (t) => {
  const { repo, other, target } = await landUnderAPush(t, revertByPerson);
  expect((await target.run()).reason).toBe('change reverted');

  const retried = await harness(t, {
    root: repo.root,
    config: CONFIG,
    issue: { ...ISSUE, labels: [] },
  });
  useRealBase(retried);
  const report = await retried.run();

  expect([report.outcome, report.reason]).toStrictEqual(['done', undefined]);
  expect(retried.closed).toStrictEqual([7]);
  expect(await git(other, 'show', `${await remoteMain(other)}:implementer.txt`)).toBe(
    'implementer',
  );
});

for (const [newer, conclusion] of [
  ['fails its checks', 'failure'],
  ['has no checks', 'none'],
] as const) {
  test(`a user whose landed checks are cancelled by a newer push that ${newer} gets the issue handed over and the base left unsettled, with no revert`, async (t) => {
    const { other, ci, target } = await landUnderAPush(t);
    await writeFile(ci.newest, conclusion);

    const report = await target.run();

    expect([report.outcome, report.reason]).toStrictEqual(['needs-human', 'main checks cancelled']);
    expect(report.halt).toBe(undefined);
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

for (const [edit, push, older, checks] of [
  ['', revertByPerson, 'success', 'pass'],
  [' and then edits the same lines', revertAndEditByPerson, 'success', 'pass'],
  ['', revertByPerson, 'none', 'are missing'],
] as const) {
  test(`a user who reverts a landed change on main${edit} while its checks run, and whose checks then ${checks}, finds the issue open with the revert named and the run not halted`, async (t) => {
    const { repo, ci, target } = await landUnderAPush(t, push);
    await writeFile(ci.older, older);

    const report = await target.run();

    expect([report.outcome, report.reason]).toStrictEqual(['needs-human', 'change reverted']);
    expect(report.halt).toBe(undefined);
    expect(target.closed).toStrictEqual([]);
    expect(target.labels.map(({ label }) => label)).not.toContain('status:done');
    expect(target.comments.at(-1)).toContain('The change was reverted on main');
    expect((await target.state())?.landed).toBe(undefined);
    expect(await git(repo.root, 'show', '7:implementer.txt')).toBe('implementer');
  });
}

test('a user who retries an issue they reverted while its checks passed gets the change landed again and the issue closed', async (t) => {
  const { repo, other, ci, target } = await landUnderAPush(t, revertByPerson);
  await writeFile(ci.older, 'success');
  expect((await target.run()).reason).toBe('change reverted');

  const retried = await harness(t, {
    root: repo.root,
    config: CONFIG,
    issue: { ...ISSUE, labels: [] },
  });
  useRealBase(retried);
  const report = await retried.run();

  expect([report.outcome, report.reason]).toStrictEqual(['done', undefined]);
  expect(retried.closed).toStrictEqual([7]);
  expect(await git(other, 'show', `${await remoteMain(other)}:implementer.txt`)).toBe(
    'implementer',
  );
});

test('a user who stops the run while the checks of a landed issue run, reverts the change and resumes after the checks pass finds the issue open with the revert named', async (t) => {
  const { repo, other, ci, target } = await landUnderAPush(t, async () => {});
  await writeFile(ci.older, 'success');
  target.context.ports.waitForCiChecks = async () => {
    target.stopNow();
    throw new Error('The run stopped.');
  };
  expect((await target.run()).outcome).toBe('stopped');
  await revertByPerson(other);

  const resumed = await harness(t, {
    root: repo.root,
    config: CONFIG,
    issue: { ...ISSUE, labels: [] },
  });
  useRealBase(resumed);
  const report = await resumed.run();

  expect([report.outcome, report.reason]).toStrictEqual(['needs-human', 'change reverted']);
  expect(report.halt).toBe(undefined);
  expect(resumed.closed).toStrictEqual([]);
  expect((await resumed.state())?.landed).toBe(undefined);
  expect(await git(repo.root, 'show', '7:implementer.txt')).toBe('implementer');
});

for (const [base, push] of [
  ['holds the landed change after a later push', pushByPerson],
  ['did not move', async () => {}],
] as const) {
  test(`a user whose landed checks pass while main ${base} gets the issue closed as done`, async (t) => {
    const { ci, target } = await landUnderAPush(t, push);
    await writeFile(ci.older, 'success');

    const report = await target.run();

    expect([report.outcome, report.reason]).toStrictEqual(['done', undefined]);
    expect(target.closed).toStrictEqual([7]);
    expect(target.labels.at(-1)!.label).toBe('status:done');
  });
}

test('a user whose landed checks pass but whose main cannot then be read for a revert gets the issue handed over with the failed read named and the base left unsettled', async (t) => {
  const { ci, target } = await landUnderAPush(t);
  await writeFile(ci.older, 'success');
  target.context.ports.newerBaseHead = async () => {
    throw new Error('could not resolve host');
  };

  const report = await target.run();

  expect([report.outcome, report.reason]).toStrictEqual(['needs-human', 'checks error']);
  expect(report.halt).toBe(undefined);
  expect(target.closed).toStrictEqual([]);
  expect(target.comments.at(-1)).toContain('The check for a revert on main failed');
  expect(target.comments.at(-1)).toContain('could not resolve host');
  expect(target.comments.at(-1)).toContain('no run lands another change');
  expect((await target.state())?.landed).toHaveLength(1);
});
