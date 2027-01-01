import { mkdir, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { expect, test, type TestContext } from 'vitest';
import { must, withDefaultTimeout } from '../src/shared/exec.mts';
import { isOnBase } from '../src/shared/git.mts';
import { pendingIssues } from '../src/worker/pending.mts';
import { processIssue } from '../src/worker/pipeline.mts';
import { readState, stateDir, writeState } from '../src/shared/state.mts';
import { clones, commit, git } from './clones.mts';
import { APPROVE, changes, type Harness, harness, ISSUE, runLoop, SAVED } from './harness.mts';
import { tempDir } from './temp-dir.mts';

const IN_REVIEW = { ...ISSUE, labels: ['status:in-review'] };

test('a user whose change lands and whose first read of its checks on main fails gets the issue handed over with the error, the landed commit kept and the base left unsettled', async (t) => {
  const target = await harness(t, { verdicts: [APPROVE, APPROVE] });
  target.context.ports.waitForCiChecks = async () => {
    throw new Error('gh: HTTP 401: Bad credentials');
  };
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('checks error');
  expect(report.halt).toBe(undefined);
  expect(target.reverts).toStrictEqual([]);
  expect((await target.state())?.landed).toStrictEqual(['2']);
  expect(target.comments.at(-1) ?? '').toMatch(
    /The read of the checks on main failed: gh: HTTP 401: Bad credentials\..*landed commit is on `main`.*checks were not awaited/s,
  );
  const other = await processIssue(target.context, { ...ISSUE, number: 8 });
  expect(other.outcome).toBe('stopped');
  expect(other.reason).toBe('base unchecked');
  expect(target.landed).toStrictEqual(['2']);
});

test('a user who resumes an issue with a push to main saved and whose fetch of main fails gets the issue handed over and the base left unsettled', async (t) => {
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: { ...SAVED, pushing: '9' },
    baseFetchFails: true,
  });
  const report = await target.run();
  expect(report.outcome).toBe('error');
  expect(report.reason).toBe('fetch failed');
  expect(report.halt).toBe(undefined);
  expect((await target.state())?.pushing).toBe('9');
  expect(target.comments.at(-1) ?? '').toMatch(
    /fetch failed.*a push may be on `main`.*checks were not awaited/s,
  );
});

test('a user who resumes an issue with a change landed on main and whose worktree fails gets the issue handed over and the base left unsettled', async (t) => {
  const target = await harness(t, { issue: IN_REVIEW, saved: { ...SAVED, landed: ['0'] } });
  target.context.ports.addWorktree = async () => {
    throw new Error('git worktree add: disk full');
  };
  const report = await target.run();
  expect(report.outcome).toBe('error');
  expect(report.halt).toBe(undefined);
  expect((await target.state())?.landed).toStrictEqual(['0']);
  expect(target.comments.at(-1) ?? '').toMatch(
    /disk full.*landed commit is on `main`.*checks were not awaited/s,
  );
});

test('a user whose new issue fails with an error before anything lands gets the issue ended in error and the run kept going', async (t) => {
  const target = await harness(t);
  target.context.ports.addWorktree = async () => {
    throw new Error('git worktree add: disk full');
  };
  const report = await target.run();
  expect(report.outcome).toBe('error');
  expect(report.halt).toBe(undefined);
});

test('a user who resumes an issue with a change landed on main and whose check for an unlanded fix fails gets the issue handed over and the base left unsettled', async (t) => {
  const target = await harness(t, { issue: IN_REVIEW, saved: { ...SAVED, landed: ['0'] } });
  target.context.ports.revision = async () => '1';
  target.context.ports.isLanded = async () => {
    throw new Error('git merge-base: bad object');
  };
  const report = await target.run();
  expect(report.outcome).toBe('error');
  expect(report.halt).toBe(undefined);
  expect((await target.state())?.landed).toStrictEqual(['0']);
  expect(target.comments.at(-1) ?? '').toMatch(
    /bad object.*landed commit is on `main`.*checks were not awaited/s,
  );
});

const OTHER = { ...ISSUE, number: 8 };

test('a user whose issue was handed over on a checks error gets no other issue landed by the next run until the halted commit has its checks read', async (t) => {
  const first = await harness(t, { verdicts: [APPROVE, APPROVE] });
  first.context.ports.waitForCiChecks = async () => {
    throw new Error('gh: API rate limit exceeded');
  };
  expect((await first.run()).reason).toBe('checks error');
  expect(first.comments.at(-1) ?? '').toMatch(
    /no run lands another change until this issue resumes/,
  );
  const root = first.context.repo.root;
  const second = await harness(t, { root, issue: OTHER });
  const blocked = await second.run();
  expect(blocked.outcome).toBe('stopped');
  expect(blocked.reason).toBe('base unchecked');
  expect(blocked.halt).toBe(undefined);
  expect(second.landed).toStrictEqual([]);
  expect(
    second.events.some(
      (record) => record['kind'] === 'land.blocked' && String(record['issues']) === '7',
    ),
  ).toBeTruthy();
  const answered = await harness(t, { root, issue: { ...ISSUE, labels: [] }, baseMoved: true });
  expect((await answered.run()).outcome).toBe('done');
  expect(answered.baseWaits).toStrictEqual(['2']);
  const third = await harness(t, { root, issue: OTHER });
  expect((await third.run()).outcome).toBe('done');
  expect(third.landed.length).toBe(1);
});

test('a person with write access who links an open blocker to an issue halted on a checks error gets the next run to release its block and land another issue', async (t) => {
  const first = await harness(t, { verdicts: [APPROVE, APPROVE] });
  first.context.ports.waitForCiChecks = async () => {
    throw new Error('gh: API rate limit exceeded');
  };
  expect((await first.run()).reason).toBe('checks error');
  expect(first.comments.at(-1) ?? '').toMatch(/person with write access[^.]*block/i);
  const root = first.context.repo.root;
  const given = await harness(t, { root, issue: { ...ISSUE, labels: [] }, blockers: ['#99'] });
  expect((await given.run()).outcome).toBe('skipped');
  expect(given.events.some((record) => record['kind'] === 'land.released')).toBeTruthy();
  const state = await given.state();
  expect(state?.halted).toBe(undefined);
  expect(state?.landed).toStrictEqual(['2']);
  const other = await harness(t, { root, issue: OTHER });
  expect((await other.run()).outcome).toBe('done');
  expect(other.landed.length).toBe(1);
});

test('a person without write access who links an open blocker to a halted issue gets the issue skipped with the block kept and no other issue landed', async (t) => {
  const root = await haltOnChecksError(t);
  const given = await harness(t, {
    root,
    issue: { ...ISSUE, labels: [] },
    blockers: ['#99'],
    blockLinkers: ['triager'],
  });
  expect((await given.run()).outcome).toBe('skipped');
  expect(!given.events.some((record) => record['kind'] === 'land.released')).toBeTruthy();
  expect((await given.state())?.halted).toBe(true);
  const other = await harness(t, { root, issue: OTHER });
  expect((await other.run()).reason).toBe('base unchecked');
  expect(other.landed).toStrictEqual([]);
});

test('a writer who links an open blocker to a halted issue before a person without write access links another sees the block released and another issue land', async (t) => {
  const root = await haltOnChecksError(t);
  const given = await harness(t, {
    root,
    issue: { ...ISSUE, labels: [] },
    blockers: ['#98', '#99'],
    blockLinkers: ['maintainer', 'triager'],
  });
  expect((await given.run()).outcome).toBe('skipped');
  expect((await given.state())?.halted).toBe(undefined);
  const other = await harness(t, { root, issue: OTHER });
  expect((await other.run()).outcome).toBe('done');
});

async function haltOnChecksError(t: Parameters<typeof harness>[0]): Promise<string> {
  const first = await harness(t, { verdicts: [APPROVE, APPROVE] });
  first.context.ports.waitForCiChecks = async () => {
    throw new Error('gh: API rate limit exceeded');
  };
  expect((await first.run()).reason).toBe('checks error');
  return first.context.repo.root;
}

test('a user whose halted issue was deleted gets the next run to release its block and land another issue', async (t) => {
  const root = await haltOnChecksError(t);
  const other = await harness(t, { root, issue: OTHER, open: [OTHER] });
  const view = other.context.ports.viewIssue;
  other.context.ports.viewIssue = async (repo, number) => {
    if (number !== 7) {
      return view(repo, number);
    }
    throw new Error(
      'gh issue view 7 failed with code 1: GraphQL: Could not resolve to an issue or pull request with the number of 7. (repository.issue)',
    );
  };
  await pendingIssues(other.context);
  expect(
    other.events.some(
      (record) =>
        record['kind'] === 'land.released' &&
        record['issue'] === 7 &&
        record['reason'] === 'issue not found',
    ),
  ).toBeTruthy();
  const state = await readState(other.context.repo, 7);
  expect(state?.halted).toBe(undefined);
  expect(state?.landed).toStrictEqual(['2']);
  expect((await other.run()).outcome).toBe('done');
  expect(other.landed.length).toBe(1);
});

test('a user whose halted issue cannot be read during a network outage gets no other issue landed by that run', async (t) => {
  const root = await haltOnChecksError(t);
  const other = await harness(t, { root, issue: OTHER, open: [OTHER] });
  const view = other.context.ports.viewIssue;
  other.context.ports.viewIssue = async (repo, number) => {
    if (number !== 7) {
      return view(repo, number);
    }
    throw new Error('gh issue view 7 failed with code 1: error connecting to api.github.com');
  };
  await pendingIssues(other.context);
  expect(!other.events.some((record) => record['kind'] === 'land.released')).toBeTruthy();
  expect((await readState(other.context.repo, 7))?.halted).toBe(true);
  const blocked = await other.run();
  expect(blocked.reason).toBe('base unchecked');
  expect(other.landed).toStrictEqual([]);
});

test('a user whose issue was handed over on a push unknown gets no other issue landed by the next run until the halted push is settled', async (t) => {
  const first = await harness(t, { pushLandsAndFails: true, baseFetchFails: true });
  expect((await first.run()).reason).toBe('push unknown');
  const root = first.context.repo.root;
  const second = await harness(t, { root, issue: OTHER });
  const blocked = await second.run();
  expect(blocked.outcome).toBe('stopped');
  expect(blocked.reason).toBe('base unchecked');
  expect(second.landed).toStrictEqual([]);
  const answered = await harness(t, { root, issue: { ...ISSUE, labels: [] }, baseMoved: true });
  expect((await answered.run()).outcome).toBe('done');
  expect(answered.baseWaits).toStrictEqual(['2']);
  const third = await harness(t, { root, issue: OTHER });
  expect((await third.run()).outcome).toBe('done');
  expect(third.landed.length).toBe(1);
});

test('a user whose resume failed before it checked a landed commit gets no other issue landed by the next run', async (t) => {
  const first = await harness(t, { issue: IN_REVIEW, saved: { ...SAVED, landed: ['0'] } });
  first.context.ports.addWorktree = async () => {
    throw new Error('git worktree add: disk full');
  };
  expect((await first.run()).halt).toBe(undefined);
  const second = await harness(t, { root: first.context.repo.root, issue: OTHER });
  expect((await second.run()).reason).toBe('base unchecked');
  expect(second.landed).toStrictEqual([]);
});

test('a user who answers one of two issues halted with unchecked commits on main gets its landed commit checked and the issue done', async (t) => {
  const first = await harness(t, { verdicts: [APPROVE, APPROVE] });
  first.context.ports.waitForCiChecks = async () => {
    throw new Error('gh: API rate limit exceeded');
  };
  expect((await first.run()).reason).toBe('checks error');
  const root = first.context.repo.root;
  await writeState(first.context.repo, {
    ...SAVED,
    issue: 8,
    branch: 'issue-8',
    phase: 'approved',
    landed: ['5'],
    halted: true,
  });
  const answered = await harness(t, { root, issue: { ...ISSUE, labels: [] }, baseMoved: true });
  expect((await answered.run()).outcome).toBe('done');
  expect(answered.baseWaits).toStrictEqual(['2']);
});

for (const state of ['timeout', 'cancelled'] as const) {
  test(`a user whose issue was handed over on main checks ${state} gets no other issue landed by the next run`, async (t) => {
    const first = await harness(t, { baseChecks: [state] });
    expect((await first.run()).reason).toBe(`main checks ${state}`);
    expect(first.comments.at(-1) ?? '').toMatch(
      /no run lands another change until this issue resumes/,
    );
    const second = await harness(t, { root: first.context.repo.root, issue: OTHER });
    expect((await second.run()).reason).toBe('base unchecked');
    expect(second.landed).toStrictEqual([]);
  });
}

test('a user whose resume with a landed commit failed its setup gets no other issue landed by the next run', async (t) => {
  const first = await harness(t, {
    issue: IN_REVIEW,
    saved: { ...SAVED, landed: ['0'] },
    setupCode: 1,
  });
  expect((await first.run()).reason).toBe('setup failed');
  const second = await harness(t, { root: first.context.repo.root, issue: OTHER });
  expect((await second.run()).reason).toBe('base unchecked');
  expect(second.landed).toStrictEqual([]);
});

const OLDER = { ...ISSUE, number: 5, createdAt: '2025-12-01T00:00:00Z' };

for (const concurrency of [1, 2]) {
  test(`a user who answers a halted issue while an older issue is held back by it gets the halted commit checked and the older issue landed (concurrency ${concurrency})`, async (t) => {
    const first = await harness(t, { verdicts: [APPROVE, APPROVE] });
    first.context.ports.waitForCiChecks = async () => {
      throw new Error('gh: API rate limit exceeded');
    };
    expect((await first.run()).reason).toBe('checks error');
    const root = first.context.repo.root;
    await writeState(first.context.repo, {
      ...SAVED,
      issue: 5,
      branch: 'issue-5',
      phase: 'approved',
    });
    const answered = { ...ISSUE, labels: [] };
    let blocked = (): void => undefined;
    const landBlocked = new Promise<void>((resolve) => {
      blocked = resolve;
    });
    const next = await harness(t, {
      root,
      open: [answered, OLDER],
      baseMoved: true,
      config: { concurrency },
      onEvent: (record) => {
        if (record['kind'] === 'land.blocked') {
          blocked();
        }
      },
    });
    if (concurrency > 1) {
      const discardChanges = next.context.ports.discardChanges;
      next.context.ports.discardChanges = async (...args) => {
        if (args[2] === '7') {
          await landBlocked;
        }
        return discardChanges(...args);
      };
    }
    const reports = await runLoop(next, concurrency);
    const seven = reports.find((report) => report.issue === 7);
    expect(seven?.outcome).toBe('done');
    expect(next.baseWaits.slice(0, 1)).toStrictEqual(['2']);
    expect(await readState(next.context.repo, 7)).toBe(undefined);
    const five = reports.filter((report) => report.issue === 5);
    expect(five.map((report) => report.reason)).toStrictEqual(
      concurrency === 1 ? [undefined] : ['base unchecked', undefined],
    );
    expect(five.at(-1)?.outcome).toBe('done');
    expect(next.landed.length).toBe(1);
  });
}

test('a user whose halted issue is resumed, reverted and later handed over with a new commit kept on main gets the halt saved and no other issue landed by the next run', async (t) => {
  const first = await harness(t, { verdicts: [APPROVE, APPROVE] });
  first.context.ports.waitForCiChecks = async () => {
    throw new Error('gh: API rate limit exceeded');
  };
  expect((await first.run()).reason).toBe('checks error');
  const root = first.context.repo.root;
  const answered = { ...ISSUE, labels: [] };
  const reverted = await harness(t, {
    root,
    issue: answered,
    baseChecks: ['fail'],
    fixerText: 'unrelated: the server does not mount the release',
  });
  expect((await reverted.run()).reason).toBe('unrelated failure');
  expect(reverted.reverts.length).toBe(1);
  expect((await reverted.state())?.halted).toBe(undefined);
  const kept = await harness(t, {
    root,
    issue: answered,
    verdicts: [APPROVE],
    baseChecks: ['fail'],
    fixerText: 'unrelated: the server does not mount the release',
    revertFails: true,
  });
  expect((await kept.run()).reason).toBe('unrelated failure');
  const state = await kept.state();
  expect(state?.landed?.length).toBe(1);
  expect(state?.halted).toBe(true);
  const other = await harness(t, { root, issue: OTHER });
  expect((await other.run()).reason).toBe('base unchecked');
  expect(other.landed).toStrictEqual([]);
  expect(other.events.some((record) => record['kind'] === 'land.blocked')).toBeTruthy();
});

test('a user whose halted issue is resumed and whose revert of its landed commit fails gets the saved halt kept', async (t) => {
  const first = await harness(t, { verdicts: [APPROVE, APPROVE] });
  first.context.ports.waitForCiChecks = async () => {
    throw new Error('gh: API rate limit exceeded');
  };
  expect((await first.run()).reason).toBe('checks error');
  const kept = await harness(t, {
    root: first.context.repo.root,
    issue: { ...ISSUE, labels: [] },
    baseChecks: ['fail'],
    fixerText: 'unrelated: the server does not mount the release',
    revertFails: true,
  });
  expect((await kept.run()).reason).toBe('unrelated failure');
  const state = await kept.state();
  expect((state?.landed ?? []).includes('2')).toBeTruthy();
  expect(state?.halted).toBe(true);
});

test('a user whose halted issue is resumed with a push that never reached main gets the saved halt cleared', async (t) => {
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: { ...SAVED, pushing: '9', halted: true },
    verdicts: [changes('more')],
  });
  target.context.ports.isOnBase = async () => false;
  await target.run();
  expect((await target.state())?.halted).toBe(undefined);
});

test('a user whose halted issue is resumed and finds its revert already on main gets the saved halt cleared', async (t) => {
  const target = await harness(t, {
    issue: { ...ISSUE, labels: [] },
    saved: { ...SAVED, landed: ['2'], reverting: '3', halted: true },
  });
  target.context.ports.isOnBase = async (_worktree, _base, _remote, sha) => sha === '3';
  expect((await target.run()).reason).toBe('revert stopped');
  const state = await target.state();
  expect(state?.landed).toBe(undefined);
  expect(state?.halted).toBe(undefined);
});

test('a user whose issue keeps a halt with nothing on main and fails its push gets the saved halt cleared', async (t) => {
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: { ...SAVED, phase: 'approved', halted: true },
    pushRejects: 99,
  });
  target.context.ports.isOnBase = async () => false;
  expect((await target.run()).reason).toBe('push failed');
  expect((await target.state())?.halted).toBe(undefined);
});

test('a user whose fix for main lands with checks that cannot be read gets no revert and no other issue landed by the next run', async (t) => {
  const first = await harness(t, {
    baseChecks: ['fail'],
    fixerText: 'Done.\ncommit: fix: repair main',
  });
  const ports = first.context.ports;
  const waitForCiChecks = ports.waitForCiChecks;
  ports.waitForCiChecks = async (...args) => {
    if (first.landed.length > 1) {
      throw new Error('gh: could not resolve host');
    }
    return waitForCiChecks(...args);
  };
  const report = await first.run();
  expect(report.reason).toBe('checks error');
  expect(report.halt).toBe(undefined);
  expect(first.reverts).toStrictEqual([]);
  expect((await first.state())?.halted).toBe(true);
  const second = await harness(t, { root: first.context.repo.root, issue: OTHER });
  expect((await second.run()).reason).toBe('base unchecked');
  expect(second.landed).toStrictEqual([]);
});

test('a user whose revert push on main fails and whose fetch of main fails too gets the halt saved and no other issue landed by the next run', async (t) => {
  const first = await harness(t, { config: { maxCiFixes: 0 }, baseChecks: ['fail'] });
  first.context.ports.revertOnBase = async (_worktree, revert) => {
    await revert.pushing('9');
    throw new Error('git fetch: could not resolve host');
  };
  const report = await first.run();
  expect(report.reason).toBe('check budget');
  expect(report.halt).toBe(undefined);
  const saved = await first.state();
  expect(saved?.halted).toBe(true);
  expect(saved?.reverting).toBe('9');
  const comment = first.comments.at(-1) ?? '';
  expect(comment).toMatch(/revert may be on `main`, and its checks were not awaited/);
  expect(comment).toMatch(/no run lands another change until this issue resumes/);
  expect(comment).not.toMatch(/The landed commits stay/);
  const second = await harness(t, { root: first.context.repo.root, issue: OTHER });
  expect((await second.run()).reason).toBe('base unchecked');
  expect(second.landed).toStrictEqual([]);
});

test('a user whose other issue has a state file that cannot be read gets the landing held as base unchecked and the change not pushed', async (t) => {
  const target = await harness(t);
  const folder = stateDir(target.context.repo.root);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, '8.json'), '{ "issue": 8');
  const report = await target.run();
  expect(report.outcome).toBe('stopped');
  expect(report.reason).toBe('base unchecked');
  expect(report.halt).toBe(undefined);
  expect(target.landed).toStrictEqual([]);
  expect(
    target.events.some(
      (record) => record['kind'] === 'land.blocked' && String(record['issues']) === '8',
    ),
  ).toBeTruthy();
  const unreadable = target.events.find((record) => record['kind'] === 'state.unreadable')!;
  expect(unreadable).toBeTruthy();
  expect(unreadable['issue']).toBe(8);
  expect(String(unreadable['error'])).toMatch(/8\.json is not valid JSON/);
});

test('a user whose landing issue has a state file that cannot be read still gets the change landed', async (t) => {
  const target = await harness(t, { saved: { ...SAVED, phase: 'approved' } });
  const folder = stateDir(target.context.repo.root);
  const discardChanges = target.context.ports.discardChanges;
  target.context.ports.discardChanges = async (...args) => {
    const moved = await discardChanges(...args);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, '7.json'), '{ "issue": 7');
    return moved;
  };
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.landed.length).toBe(1);
  expect(!target.events.some((record) => record['kind'] === 'land.blocked')).toBeTruthy();
});

async function commitOnMain(): Promise<{ root: string; sha: string }> {
  const { repo, other } = await clones();
  const sha = await commit(other, 'pushed.txt');
  await git(other, 'push', '-q', 'origin', 'main');
  return { root: repo.root, sha };
}

async function breakAncestryCheck(t: TestContext, target: Harness, root: string, failure: string) {
  target.context.ports.isOnBase = (_worktree, base, remote, sha) =>
    isOnBase(root, base, remote, sha);
  const real = await must('sh', ['-c', 'command -v git']);
  const bin = await tempDir();
  await writeFile(
    join(bin, 'git'),
    `#!/bin/sh
case " $* " in
  *" merge-base --is-ancestor "*) ${failure} ;;
esac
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

for (const { name, failure, timeoutMs } of [
  { name: 'fails with code 128', failure: 'exit 128', timeoutMs: 60_000 },
  { name: 'times out', failure: 'exec sleep 30', timeoutMs: 3_000 },
  { name: 'is killed by a signal', failure: 'kill -9 $$', timeoutMs: 60_000 },
]) {
  test(`a user who resumes an issue with a push to main saved and whose git ancestry check ${name} gets the issue handed over, the base left unsettled and the push kept`, async (t) => {
    const { root, sha } = await commitOnMain();
    const target = await harness(t, {
      issue: IN_REVIEW,
      saved: { ...SAVED, pushing: sha, halted: true },
    });
    await breakAncestryCheck(t, target, root, failure);
    const report = await withDefaultTimeout(timeoutMs, target.run);
    expect(report.halt).toBe(undefined);
    const state = await target.state();
    expect(state?.pushing).toBe(sha);
    expect(state?.halted).toBe(true);
    expect(target.comments.at(-1) ?? '').toMatch(/a push may be on `main`/);
  });

  test(`a user who resumes an issue with a revert on main saved and whose git ancestry check ${name} gets the revert kept`, async (t) => {
    const { root, sha } = await commitOnMain();
    const target = await harness(t, {
      issue: { ...ISSUE, labels: [] },
      saved: { ...SAVED, landed: ['2'], reverting: sha, halted: true },
    });
    await breakAncestryCheck(t, target, root, failure);
    const report = await withDefaultTimeout(timeoutMs, target.run);
    expect(report.halt).toBe(undefined);
    const state = await target.state();
    expect(state?.reverting).toBe(sha);
    expect(state?.halted).toBe(true);
    expect(target.comments.at(-1) ?? '').toMatch(/a revert may be on `main`/);
  });

  test(`a user whose push to main fails and whose git ancestry check then ${name} gets the issue handed over as push unknown and the base left unsettled`, async (t) => {
    const { root } = await commitOnMain();
    const target = await harness(t, { pushRejects: 99 });
    await breakAncestryCheck(t, target, root, failure);
    const report = await withDefaultTimeout(timeoutMs, target.run);
    expect(report.reason).toBe('push unknown');
    expect(report.halt).toBe(undefined);
    const state = await target.state();
    expect(state?.pushing).toBeDefined();
    expect(state?.halted).toBe(true);
  });
}
