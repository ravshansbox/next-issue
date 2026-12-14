import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { pendingIssues } from '../src/worker/pending.mts';
import { processIssue } from '../src/worker/pipeline.mts';
import { readState, stateDir, writeState } from '../src/shared/state.mts';
import { APPROVE, changes, harness, ISSUE, runLoop, SAVED } from './harness.mts';

const IN_REVIEW = { ...ISSUE, labels: ['status:in-review'] };

test('a user whose change lands and whose first read of its checks on main fails gets the issue handed over with the error, the landed commit kept and the run halted', async (t) => {
  const target = await harness(t, { verdicts: [APPROVE, APPROVE] });
  target.context.ports.waitForCiChecks = async () => {
    throw new Error('gh: HTTP 401: Bad credentials');
  };
  const report = await target.run();
  assert.equal(report.outcome, 'needs-human');
  assert.equal(report.reason, 'checks error');
  assert.equal(report.halt, true);
  assert.deepEqual(target.reverts, []);
  assert.deepEqual((await target.state())?.landed, ['2']);
  assert.match(
    target.comments.at(-1) ?? '',
    /The read of the checks on main failed: gh: HTTP 401: Bad credentials\..*landed commit is on `main`.*checks were not awaited/s,
  );
  const other = await processIssue(target.context, { ...ISSUE, number: 8 });
  assert.equal(other.outcome, 'stopped');
  assert.equal(other.reason, 'run halted');
  assert.deepEqual(target.landed, ['2']);
});

test('a user who resumes an issue with a push to main saved and whose fetch of main fails gets the issue handed over and the run halted', async (t) => {
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: { ...SAVED, pushing: '9' },
    baseFetchFails: true,
  });
  const report = await target.run();
  assert.equal(report.outcome, 'error');
  assert.equal(report.reason, 'fetch failed');
  assert.equal(report.halt, true);
  assert.equal(target.context.halted, true);
  assert.equal((await target.state())?.pushing, '9');
  assert.match(
    target.comments.at(-1) ?? '',
    /fetch failed.*a push may be on `main`.*checks were not awaited/s,
  );
});

test('a user who resumes an issue with a change landed on main and whose worktree fails gets the issue handed over and the run halted', async (t) => {
  const target = await harness(t, { issue: IN_REVIEW, saved: { ...SAVED, landed: ['0'] } });
  target.context.ports.addWorktree = async () => {
    throw new Error('git worktree add: disk full');
  };
  const report = await target.run();
  assert.equal(report.outcome, 'error');
  assert.equal(report.halt, true);
  assert.deepEqual((await target.state())?.landed, ['0']);
  assert.match(
    target.comments.at(-1) ?? '',
    /disk full.*landed commit is on `main`.*checks were not awaited/s,
  );
});

test('a user whose new issue fails with an error before anything lands gets the issue ended in error and the run kept going', async (t) => {
  const target = await harness(t);
  target.context.ports.addWorktree = async () => {
    throw new Error('git worktree add: disk full');
  };
  const report = await target.run();
  assert.equal(report.outcome, 'error');
  assert.equal(report.halt, undefined);
  assert.equal(target.context.halted, false);
});

test('a user who resumes an issue with a change landed on main and whose check for an unlanded fix fails gets the issue handed over and the run halted', async (t) => {
  const target = await harness(t, { issue: IN_REVIEW, saved: { ...SAVED, landed: ['0'] } });
  target.context.ports.revision = async () => '1';
  target.context.ports.isLanded = async () => {
    throw new Error('git merge-base: bad object');
  };
  const report = await target.run();
  assert.equal(report.outcome, 'error');
  assert.equal(report.halt, true);
  assert.deepEqual((await target.state())?.landed, ['0']);
  assert.match(
    target.comments.at(-1) ?? '',
    /bad object.*landed commit is on `main`.*checks were not awaited/s,
  );
});

const OTHER = { ...ISSUE, number: 8 };

test('a user whose run halted on a checks error gets no other issue landed by the next run until the halted commit has its checks read', async (t) => {
  const first = await harness(t, { verdicts: [APPROVE, APPROVE] });
  first.context.ports.waitForCiChecks = async () => {
    throw new Error('gh: API rate limit exceeded');
  };
  assert.equal((await first.run()).reason, 'checks error');
  assert.match(first.comments.at(-1) ?? '', /no run lands another change until this issue resumes/);
  const root = first.context.repo.root;
  const second = await harness(t, { root, issue: OTHER });
  const blocked = await second.run();
  assert.equal(blocked.outcome, 'stopped');
  assert.equal(blocked.reason, 'base unchecked');
  assert.equal(blocked.halt, true);
  assert.deepEqual(second.landed, []);
  assert.ok(
    second.events.some(
      (record) => record['kind'] === 'land.blocked' && String(record['issues']) === '7',
    ),
  );
  const answered = await harness(t, { root, issue: { ...ISSUE, labels: [] }, baseMoved: true });
  assert.equal((await answered.run()).outcome, 'done');
  assert.deepEqual(answered.baseWaits, ['2']);
  const third = await harness(t, { root, issue: OTHER });
  assert.equal((await third.run()).outcome, 'done');
  assert.equal(third.landed.length, 1);
});

test('a person with write access who gives up on an issue halted on a checks error with the skip label gets the next run to release its block and land another issue', async (t) => {
  const first = await harness(t, { verdicts: [APPROVE, APPROVE] });
  first.context.ports.waitForCiChecks = async () => {
    throw new Error('gh: API rate limit exceeded');
  };
  assert.equal((await first.run()).reason, 'checks error');
  assert.match(
    first.comments.at(-1) ?? '',
    /or a person with write access gives it up with the skip label/,
  );
  const root = first.context.repo.root;
  const given = await harness(t, { root, issue: { ...ISSUE, labels: ['status:blocked'] } });
  assert.equal((await given.run()).outcome, 'skipped');
  assert.ok(given.events.some((record) => record['kind'] === 'land.released'));
  const state = await given.state();
  assert.equal(state?.halted, undefined);
  assert.deepEqual(state?.landed, ['2']);
  const other = await harness(t, { root, issue: OTHER });
  assert.equal((await other.run()).outcome, 'done');
  assert.equal(other.landed.length, 1);
});

test('a person without write access who adds the skip label to a halted issue gets the issue skipped with the block kept and no other issue landed', async (t) => {
  const root = await haltOnChecksError(t);
  const given = await harness(t, {
    root,
    issue: { ...ISSUE, labels: ['status:blocked'] },
    skipLabeler: 'triager',
  });
  assert.equal((await given.run()).outcome, 'skipped');
  assert.ok(!given.events.some((record) => record['kind'] === 'land.released'));
  assert.equal((await given.state())?.halted, true);
  const other = await harness(t, { root, issue: OTHER });
  assert.equal((await other.run()).reason, 'base unchecked');
  assert.deepEqual(other.landed, []);
});

async function haltOnChecksError(t: Parameters<typeof harness>[0]): Promise<string> {
  const first = await harness(t, { verdicts: [APPROVE, APPROVE] });
  first.context.ports.waitForCiChecks = async () => {
    throw new Error('gh: API rate limit exceeded');
  };
  assert.equal((await first.run()).reason, 'checks error');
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
  assert.ok(
    other.events.some(
      (record) =>
        record['kind'] === 'land.released' &&
        record['issue'] === 7 &&
        record['reason'] === 'issue not found',
    ),
  );
  const state = await readState(other.context.repo, 7);
  assert.equal(state?.halted, undefined);
  assert.deepEqual(state?.landed, ['2']);
  assert.equal((await other.run()).outcome, 'done');
  assert.equal(other.landed.length, 1);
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
  assert.ok(!other.events.some((record) => record['kind'] === 'land.released'));
  assert.equal((await readState(other.context.repo, 7))?.halted, true);
  const blocked = await other.run();
  assert.equal(blocked.reason, 'base unchecked');
  assert.deepEqual(other.landed, []);
});

test('a user whose run halted on a push unknown gets no other issue landed by the next run until the halted push is settled', async (t) => {
  const first = await harness(t, { pushLandsAndFails: true, baseFetchFails: true });
  assert.equal((await first.run()).reason, 'push unknown');
  const root = first.context.repo.root;
  const second = await harness(t, { root, issue: OTHER });
  const blocked = await second.run();
  assert.equal(blocked.outcome, 'stopped');
  assert.equal(blocked.reason, 'base unchecked');
  assert.deepEqual(second.landed, []);
  const answered = await harness(t, { root, issue: { ...ISSUE, labels: [] }, baseMoved: true });
  assert.equal((await answered.run()).outcome, 'done');
  assert.deepEqual(answered.baseWaits, ['2']);
  const third = await harness(t, { root, issue: OTHER });
  assert.equal((await third.run()).outcome, 'done');
  assert.equal(third.landed.length, 1);
});

test('a user whose resume failed before it checked a landed commit gets no other issue landed by the next run', async (t) => {
  const first = await harness(t, { issue: IN_REVIEW, saved: { ...SAVED, landed: ['0'] } });
  first.context.ports.addWorktree = async () => {
    throw new Error('git worktree add: disk full');
  };
  assert.equal((await first.run()).halt, true);
  const second = await harness(t, { root: first.context.repo.root, issue: OTHER });
  assert.equal((await second.run()).reason, 'base unchecked');
  assert.deepEqual(second.landed, []);
});

test('a user who answers one of two issues halted with unchecked commits on main gets its landed commit checked and the issue done', async (t) => {
  const first = await harness(t, { verdicts: [APPROVE, APPROVE] });
  first.context.ports.waitForCiChecks = async () => {
    throw new Error('gh: API rate limit exceeded');
  };
  assert.equal((await first.run()).reason, 'checks error');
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
  assert.equal((await answered.run()).outcome, 'done');
  assert.deepEqual(answered.baseWaits, ['2']);
});

for (const state of ['timeout', 'cancelled'] as const) {
  test(`a user whose run halted on main checks ${state} gets no other issue landed by the next run`, async (t) => {
    const first = await harness(t, { baseChecks: [state] });
    assert.equal((await first.run()).reason, `main checks ${state}`);
    assert.match(
      first.comments.at(-1) ?? '',
      /no run lands another change until this issue resumes/,
    );
    const second = await harness(t, { root: first.context.repo.root, issue: OTHER });
    assert.equal((await second.run()).reason, 'base unchecked');
    assert.deepEqual(second.landed, []);
  });
}

test('a user whose resume with a landed commit failed its setup gets no other issue landed by the next run', async (t) => {
  const first = await harness(t, {
    issue: IN_REVIEW,
    saved: { ...SAVED, landed: ['0'] },
    setupCode: 1,
  });
  assert.equal((await first.run()).reason, 'setup failed');
  const second = await harness(t, { root: first.context.repo.root, issue: OTHER });
  assert.equal((await second.run()).reason, 'base unchecked');
  assert.deepEqual(second.landed, []);
});

const OLDER = { ...ISSUE, number: 5, createdAt: '2025-12-01T00:00:00Z' };

for (const concurrency of [1, 2]) {
  test(`a user who answers a halted issue while an older issue is held back by it gets the halted commit checked and the older issue landed (concurrency ${concurrency})`, async (t) => {
    const first = await harness(t, { verdicts: [APPROVE, APPROVE] });
    first.context.ports.waitForCiChecks = async () => {
      throw new Error('gh: API rate limit exceeded');
    };
    assert.equal((await first.run()).reason, 'checks error');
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
    assert.equal(seven?.outcome, 'done');
    assert.deepEqual(next.baseWaits.slice(0, 1), ['2']);
    assert.equal(await readState(next.context.repo, 7), undefined);
    const five = reports.find((report) => report.issue === 5);
    if (concurrency === 1) {
      assert.equal(five?.outcome, 'done');
      assert.equal(next.landed.length, 1);
      return;
    }
    assert.equal(five?.reason, 'base unchecked');
    assert.deepEqual(next.landed, []);
    const later = await harness(t, { root, open: [OLDER] });
    const again = await runLoop(later, concurrency);
    assert.equal(again[0]?.outcome, 'done');
    assert.equal(later.landed.length, 1);
  });
}

test('a user whose halted issue is resumed, reverted and later handed over with a new commit kept on main gets the halt saved and no other issue landed by the next run', async (t) => {
  const first = await harness(t, { verdicts: [APPROVE, APPROVE] });
  first.context.ports.waitForCiChecks = async () => {
    throw new Error('gh: API rate limit exceeded');
  };
  assert.equal((await first.run()).reason, 'checks error');
  const root = first.context.repo.root;
  const answered = { ...ISSUE, labels: [] };
  const reverted = await harness(t, {
    root,
    issue: answered,
    baseChecks: ['fail'],
    fixerText: 'unrelated: the server does not mount the release',
  });
  assert.equal((await reverted.run()).reason, 'unrelated failure');
  assert.equal(reverted.reverts.length, 1);
  assert.equal((await reverted.state())?.halted, undefined);
  const kept = await harness(t, {
    root,
    issue: answered,
    verdicts: [APPROVE],
    baseChecks: ['fail'],
    fixerText: 'unrelated: the server does not mount the release',
    revertFails: true,
  });
  assert.equal((await kept.run()).reason, 'unrelated failure');
  const state = await kept.state();
  assert.equal(state?.landed?.length, 1);
  assert.equal(state?.halted, true);
  const other = await harness(t, { root, issue: OTHER });
  assert.equal((await other.run()).reason, 'base unchecked');
  assert.deepEqual(other.landed, []);
  assert.ok(other.events.some((record) => record['kind'] === 'land.blocked'));
});

test('a user whose halted issue is resumed and whose revert of its landed commit fails gets the saved halt kept', async (t) => {
  const first = await harness(t, { verdicts: [APPROVE, APPROVE] });
  first.context.ports.waitForCiChecks = async () => {
    throw new Error('gh: API rate limit exceeded');
  };
  assert.equal((await first.run()).reason, 'checks error');
  const kept = await harness(t, {
    root: first.context.repo.root,
    issue: { ...ISSUE, labels: [] },
    baseChecks: ['fail'],
    fixerText: 'unrelated: the server does not mount the release',
    revertFails: true,
  });
  assert.equal((await kept.run()).reason, 'unrelated failure');
  const state = await kept.state();
  assert.ok((state?.landed ?? []).includes('2'));
  assert.equal(state?.halted, true);
});

test('a user whose halted issue is resumed with a push that never reached main gets the saved halt cleared', async (t) => {
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: { ...SAVED, pushing: '9', halted: true },
    verdicts: [changes('more')],
  });
  target.context.ports.isOnBase = async () => false;
  await target.run();
  assert.equal((await target.state())?.halted, undefined);
});

test('a user whose halted issue is resumed and finds its revert already on main gets the saved halt cleared', async (t) => {
  const target = await harness(t, {
    issue: { ...ISSUE, labels: [] },
    saved: { ...SAVED, landed: ['2'], reverting: '3', halted: true },
  });
  target.context.ports.isOnBase = async (_worktree, _base, _remote, sha) => sha === '3';
  assert.equal((await target.run()).reason, 'revert stopped');
  const state = await target.state();
  assert.equal(state?.landed, undefined);
  assert.equal(state?.halted, undefined);
});

test('a user whose halted issue is resumed, fails the read after a rerun and has its commit reverted gets the saved halt cleared', async (t) => {
  const first = await harness(t, { verdicts: [APPROVE, APPROVE] });
  first.context.ports.waitForCiChecks = async () => {
    throw new Error('gh: API rate limit exceeded');
  };
  assert.equal((await first.run()).reason, 'checks error');
  const target = await harness(t, {
    root: first.context.repo.root,
    issue: { ...ISSUE, labels: [] },
  });
  let reads = 0;
  target.context.ports.waitForCiChecks = async () => {
    reads += 1;
    if (reads > 1) {
      throw new Error('gh: API rate limit exceeded');
    }
    return 'fail';
  };
  assert.equal((await target.run()).reason, 'checks error');
  assert.equal(target.reverts.length, 1);
  const state = await target.state();
  assert.equal(state?.landed, undefined);
  assert.equal(state?.halted, undefined);
});

test('a user whose issue keeps a halt with nothing on main and fails its push gets the saved halt cleared', async (t) => {
  const target = await harness(t, {
    issue: IN_REVIEW,
    saved: { ...SAVED, phase: 'approved', halted: true },
    pushRejects: 99,
  });
  target.context.ports.isOnBase = async () => false;
  assert.equal((await target.run()).reason, 'push failed');
  assert.equal((await target.state())?.halted, undefined);
});

async function fixChecksUnread(
  t: Parameters<typeof harness>[0],
  revert: 'fails' | 'throws' | 'unknown' | 'lands',
) {
  const first = await harness(t, {
    baseChecks: ['fail'],
    fixerText: 'Done.\ncommit: fix: repair main',
    revertFails: revert === 'fails',
  });
  const ports = first.context.ports;
  const waitForCiChecks = ports.waitForCiChecks;
  ports.waitForCiChecks = async (...args) => {
    if (first.landed.length > 1) {
      throw new Error('gh: could not resolve host');
    }
    return waitForCiChecks(...args);
  };
  if (revert === 'throws') {
    ports.revertOnBase = async () => {
      throw new Error('git fetch: could not resolve host');
    };
  }
  if (revert === 'unknown') {
    ports.revertOnBase = async (_worktree, pushed) => {
      await pushed.pushing('9');
      throw new Error('git fetch: could not resolve host');
    };
  }
  const report = await first.run();
  assert.equal(report.reason, 'checks error');
  assert.equal(report.halt, true);
  return first;
}

for (const revert of ['fails', 'throws'] as const) {
  test(`a user whose fix for main lands with checks that cannot be read and whose revert ${revert === 'fails' ? 'fails' : 'throws'} gets the halt saved and no other issue landed by the next run`, async (t) => {
    const first = await fixChecksUnread(t, revert);
    const state = await first.state();
    assert.equal(state?.landed?.length, 2);
    assert.equal(state?.halted, true);
    assert.match(
      first.comments.at(-1) ?? '',
      /no run lands another change until this issue resumes/,
    );
    const second = await harness(t, { root: first.context.repo.root, issue: OTHER });
    const blocked = await second.run();
    assert.equal(blocked.reason, 'base unchecked');
    assert.deepEqual(second.landed, []);
    assert.ok(second.events.some((record) => record['kind'] === 'land.blocked'));
  });
}

test('a user whose fix for main lands with checks that cannot be read and whose revert push may have landed gets one halt note and the halt saved', async (t) => {
  const first = await fixChecksUnread(t, 'unknown');
  const state = await first.state();
  assert.equal(state?.halted, true);
  assert.equal(state?.reverting, '9');
  const comment = first.comments.at(-1) ?? '';
  assert.match(comment, /revert may be on `main`, and its checks were not awaited/);
  assert.equal(comment.split('no run lands another change until this issue resumes').length, 2);
  const second = await harness(t, { root: first.context.repo.root, issue: OTHER });
  assert.equal((await second.run()).reason, 'base unchecked');
  assert.deepEqual(second.landed, []);
});

test('a user whose fix for main lands with checks that cannot be read and whose revert lands gets the next run to land another issue', async (t) => {
  const first = await fixChecksUnread(t, 'lands');
  assert.equal((await first.state())?.halted, undefined);
  assert.doesNotMatch(first.comments.at(-1) ?? '', /no run lands another change/);
  const second = await harness(t, { root: first.context.repo.root, issue: OTHER });
  assert.equal((await second.run()).outcome, 'done');
  assert.equal(second.landed.length, 1);
});

test('a user whose revert push on main fails and whose fetch of main fails too gets the halt saved and no other issue landed by the next run', async (t) => {
  const first = await harness(t, { config: { maxCiFixes: 0 }, baseChecks: ['fail'] });
  first.context.ports.revertOnBase = async (_worktree, revert) => {
    await revert.pushing('9');
    throw new Error('git fetch: could not resolve host');
  };
  const report = await first.run();
  assert.equal(report.reason, 'check budget');
  assert.equal(report.halt, true);
  const saved = await first.state();
  assert.equal(saved?.halted, true);
  assert.equal(saved?.reverting, '9');
  const comment = first.comments.at(-1) ?? '';
  assert.match(comment, /revert may be on `main`, and its checks were not awaited/);
  assert.match(comment, /no run lands another change until this issue resumes/);
  assert.doesNotMatch(comment, /The landed commits stay/);
  const second = await harness(t, { root: first.context.repo.root, issue: OTHER });
  assert.equal((await second.run()).reason, 'base unchecked');
  assert.deepEqual(second.landed, []);
});

test('a user whose other issue has a state file that cannot be read gets the landing held as base unchecked and the change not pushed', async (t) => {
  const target = await harness(t);
  const folder = stateDir(target.context.repo.root);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, '8.json'), '{ "issue": 8');
  const report = await target.run();
  assert.equal(report.outcome, 'stopped');
  assert.equal(report.reason, 'base unchecked');
  assert.equal(report.halt, true);
  assert.deepEqual(target.landed, []);
  assert.ok(
    target.events.some(
      (record) => record['kind'] === 'land.blocked' && String(record['issues']) === '8',
    ),
  );
  const unreadable = target.events.find((record) => record['kind'] === 'state.unreadable');
  assert.ok(unreadable);
  assert.equal(unreadable['issue'], 8);
  assert.match(String(unreadable['error']), /8\.json is not valid JSON/);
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
  assert.equal(report.outcome, 'done');
  assert.equal(target.landed.length, 1);
  assert.ok(!target.events.some((record) => record['kind'] === 'land.blocked'));
});
