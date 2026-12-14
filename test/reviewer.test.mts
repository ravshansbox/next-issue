import assert from 'node:assert/strict';
import { access, chmod, copyFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { AgentRequest } from '../src/worker/agents.mts';
import { commitAll } from '../src/shared/git-commit.mts';
import { pushToBase, reapplyRevert, revertOnBase, squashOnto } from '../src/worker/git-land.mts';
import {
  diff,
  discardChanges,
  isDirty,
  isLanded,
  isOnBase,
  latestSubject,
  type Repo,
  revision,
  setAside,
} from '../src/shared/git.mts';
import type { Recorder } from '../src/worker/observe.mts';
import type { Verdict } from '../src/worker/verdict.mts';
import { addWorktree, findWorktree, removeWorktree } from '../src/shared/worktree.mts';
import { clones, git } from './clones.mts';
import { APPROVE, changes, type Harness, harness, ISSUE, roles, SAVED } from './harness.mts';
import { tempDir } from './temp-dir.mts';

async function gitRepo(): Promise<Repo> {
  const { repo } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  return repo;
}

function withGit(target: Harness, reviewer: (worktree: string) => Promise<unknown>): void {
  const { ports } = target.context;
  const fake = ports.runAgent;
  Object.assign(ports, {
    addWorktree,
    commitAll,
    diff,
    discardChanges,
    findWorktree,
    isDirty,
    latestSubject,
    removeWorktree,
    revision,
    setAside,
    runAgent: async (recorder: Recorder, request: AgentRequest) => {
      if (request.name === 'reviewer') {
        await reviewer(request.cwd);
      } else {
        await writeFile(join(request.cwd, `${request.name}.txt`), `${request.name}\n`);
      }
      return fake(recorder, request);
    },
  });
}

test('a reviewer without a verdict hands the issue to a person', async (t) => {
  const target = await harness(t, { verdicts: [] });
  const report = await target.run();
  assert.equal(report.reason, 'no verdict');
});

test('a reviewer that says request_changes with no finding still approves', async (t) => {
  const target = await harness(t, {
    verdicts: [
      { verdict: 'request_changes', summary: 'Good.', findings: [] } as unknown as Verdict,
    ],
  });
  const report = await target.run();
  assert.equal(report.outcome, 'done');
  assert.equal(report.reviewRounds, 1);
  assert.match(target.comments[1]!, /Review: approved/);
});

test('a reviewer whose finding quotes a code block gets its verdict posted on the issue and the change landed', async (t) => {
  const detail = 'Add a test:\n```ts\nassert(x)\n```';
  const target = await harness(t, {
    verdicts: [{ summary: 'One fix.', findings: [{ severity: 'minor', detail }] }, APPROVE],
  });
  const report = await target.run();
  assert.equal(report.outcome, 'done');
  assert.match(target.comments[1]!, /Review: changes requested/);
  assert.ok(target.comments[1]!.includes(detail));
});

test('the worker counts a verdict of the wrong shape as no verdict', async (t) => {
  const target = await harness(t, {
    verdicts: [{ summary: 'x' } as unknown as Verdict],
  });
  assert.equal((await target.run()).reason, 'no verdict');
});

test('the reviewer can run commands in the worktree', async (t) => {
  const target = await harness(t);
  await target.run();
  const reviewer = target.profiles.find((entry) => entry.role === 'reviewer')!;
  assert.equal(reviewer.profile.disallowedTools.includes('Bash'), false);
  assert.match(target.prompts.at(-1)!.prompt, /run commands to prove what you say/);
});

test('a reviewer that checks out another branch leaves that branch where it was and gets branch 7 put back, so the fixer commit moves branch 7', async (t) => {
  const repo = await gitRepo();
  await git(repo.root, 'branch', 'other', 'origin/main');
  const other = await git(repo.root, 'rev-parse', 'other');
  const target = await harness(t, {
    root: repo.root,
    pressDuring: 'reviewer',
    verdicts: [changes('The count is wrong.')],
  });
  withGit(target, (worktree) => git(worktree, 'checkout', '-q', 'other'));
  assert.equal((await target.run()).outcome, 'stopped');
  const worktree = (await findWorktree(repo, 7, '7'))!;
  assert.equal(await git(repo.root, 'rev-parse', 'other'), other);
  assert.equal(await git(worktree, 'branch', '--show-current'), '7');
  assert.equal(await git(repo.root, 'rev-parse', '7'), await revision(worktree));
  await git(repo.root, 'cat-file', '-e', '7:fixer.txt');
  assert.ok(target.events.some((record) => record.kind === 'review.discard'));
});

test('a user who stops and resumes issue 7 after a reviewer detached HEAD still has the fixer commit on branch 7', async (t) => {
  const repo = await gitRepo();
  const first = await harness(t, {
    root: repo.root,
    pressDuring: 'reviewer',
    verdicts: [changes('The count is wrong.')],
  });
  withGit(first, (worktree) => git(worktree, 'checkout', '-q', '--detach', 'HEAD~1'));
  assert.equal((await first.run()).outcome, 'stopped');
  const resumed = await harness(t, { root: repo.root, stopNowDuring: 'reviewer' });
  withGit(resumed, async () => undefined);
  assert.equal((await resumed.run()).outcome, 'stopped');
  const worktree = (await findWorktree(repo, 7, '7'))!;
  assert.equal(await git(worktree, 'branch', '--show-current'), '7');
  await git(worktree, 'cat-file', '-e', 'HEAD:fixer.txt');
});

test('a user who resumes issue 7 after a stop now during the fixer gets a reviewer that sees only the branch 7 commit, and the change that lands is what the reviewer saw', async (t) => {
  const repo = await gitRepo();
  const first = await harness(t, {
    root: repo.root,
    stopNowDuring: 'fixer',
    verdicts: [changes('The count is wrong.')],
  });
  withGit(first, async () => undefined);
  const writeFiles = first.context.ports.runAgent;
  first.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'fixer') {
      await writeFile(join(request.cwd, 'implementer.txt'), 'fixed\n');
    }
    return writeFiles(recorder, request);
  };
  assert.equal((await first.run()).outcome, 'stopped');
  const worktree = (await findWorktree(repo, 7, '7'))!;
  assert.notEqual(await git(worktree, 'status', '--porcelain'), '');
  const resumed = await harness(t, { root: repo.root });
  const seen: { status: string; head: string; tree: string }[] = [];
  withGit(resumed, async (cwd) => {
    seen.push({
      status: await git(cwd, 'status', '--porcelain'),
      head: await git(cwd, 'rev-parse', 'HEAD'),
      tree: await git(cwd, 'rev-parse', 'HEAD^{tree}'),
    });
  });
  Object.assign(resumed.context.ports, { squashOnto, pushToBase });
  const branch = await git(repo.root, 'rev-parse', '7');
  assert.equal((await resumed.run()).outcome, 'done');
  assert.deepEqual(
    seen.map(({ status, head }) => ({ status, head })),
    [{ status: '', head: branch }],
  );
  await git(repo.root, 'fetch', '-q', 'origin');
  assert.equal(await git(repo.root, 'rev-parse', 'origin/main^{tree}'), seen[0]!.tree);
});

test('a person who retries issue 7 after a fixer disputed and left edits still has those edits in a dispute branch, and the reviewer sees none of them', async (t) => {
  const repo = await gitRepo();
  const first = await harness(t, {
    root: repo.root,
    verdicts: [changes('The count is wrong.')],
    fixerText: ['unrelated: the count follows the convention'],
  });
  withGit(first, async () => undefined);
  const report = await first.run();
  assert.equal(report.reason, 'dispute with changes');
  const branch = await git(repo.root, 'rev-parse', '7');
  const retried = await harness(t, { root: repo.root, stopNowDuring: 'reviewer' });
  const seen: { status: string; head: string }[] = [];
  withGit(retried, async (cwd) => {
    seen.push({
      status: await git(cwd, 'status', '--porcelain'),
      head: await git(cwd, 'rev-parse', 'HEAD'),
    });
  });
  await retried.run();
  assert.deepEqual(seen, [{ status: '', head: branch }]);
  const asides = await git(
    repo.root,
    'for-each-ref',
    '--format=%(refname:short)',
    'refs/heads/7-dispute-*',
  );
  assert.match(asides, /^7-dispute-[0-9a-f]{7}$/);
  assert.equal(await git(repo.root, 'show', `${asides}:fixer.txt`), 'fixer');
  assert.match(first.comments.at(-1)!, new RegExp(`saved in the branch \`${asides}\``));
});

function squashStoppedInHook(stopped: Harness, root: string): { head: () => string } {
  let head = '';
  stopped.context.ports.squashOnto = async (worktree, target, message) => {
    head = await revision(worktree);
    const hook = join(root, 'pre-commit');
    const started = join(root, 'hook-started');
    await writeFile(hook, `#!/bin/sh\ntouch '${started}'\nsleep 30\n`);
    await chmod(hook, 0o755);
    await git(worktree, 'config', 'core.hooksPath', root);
    const squash = squashOnto(worktree, target, message);
    let settled = false;
    void squash.then(
      () => (settled = true),
      () => (settled = true),
    );
    while (
      !settled &&
      !(await access(started).then(
        () => true,
        () => false,
      ))
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    stopped.stopNow();
    return squash;
  };
  return { head: () => head };
}

test('a user who stops now during the squash hook keeps the change on branch 7, and the resumed run lands it with no new review', async (t) => {
  const repo = await gitRepo();
  const hooks = await tempDir();
  const first = await harness(t, { root: repo.root });
  withGit(first, async () => undefined);
  const squash = squashStoppedInHook(first, hooks);
  assert.equal((await first.run()).outcome, 'stopped');
  const worktree = (await findWorktree(repo, 7, '7'))!;
  assert.equal(await git(repo.root, 'rev-parse', '7'), squash.head());
  assert.equal(await git(worktree, 'status', '--porcelain'), '');
  await git(worktree, 'config', '--unset', 'core.hooksPath');
  const resumed = await harness(t, { root: repo.root });
  withGit(resumed, async () => undefined);
  Object.assign(resumed.context.ports, { squashOnto, pushToBase });
  assert.equal((await resumed.run()).outcome, 'done');
  assert.deepEqual(roles(resumed), []);
  await git(repo.root, 'fetch', '-q', 'origin');
  await git(repo.root, 'cat-file', '-e', 'origin/main:implementer.txt');
});

function squashKilledInHook(
  killed: Harness,
  root: string,
  hooks: string,
  call: number,
): { restore: () => Promise<void> } {
  const saved = join(hooks, 'state.json');
  let calls = 0;
  killed.context.ports.squashOnto = async (worktree, target, message) => {
    calls += 1;
    if (calls === call) {
      await writeFile(
        join(hooks, 'pre-commit'),
        `#!/bin/sh\ncp '${join(root, '.next-issue', '7.json')}' '${saved}'\ntouch "$(git rev-parse --git-common-dir)/refs/heads/7.lock"\nexit 1\n`,
      );
      await chmod(join(hooks, 'pre-commit'), 0o755);
      await git(worktree, 'config', 'core.hooksPath', hooks);
    }
    try {
      return await squashOnto(worktree, target, message);
    } catch (error) {
      killed.stopNow();
      throw error;
    }
  };
  return {
    restore: async () => {
      const common = await git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir');
      await rm(join(common, 'refs', 'heads', '7.lock'));
      await git(root, 'config', '--unset', 'core.hooksPath');
      await copyFile(saved, join(root, '.next-issue', '7.json'));
    },
  };
}

test('a user whose run dies during the squash hook gets the approved change landed by the next run with no new review', async (t) => {
  const repo = await gitRepo();
  const first = await harness(t, { root: repo.root });
  withGit(first, async () => undefined);
  const killed = squashKilledInHook(first, repo.root, await tempDir(), 1);
  assert.equal((await first.run()).outcome, 'stopped');
  assert.equal(
    await git(repo.root, 'rev-parse', '7'),
    await git(repo.root, 'rev-parse', 'origin/main'),
  );
  await killed.restore();
  const resumed = await harness(t, { root: repo.root });
  withGit(resumed, async () => undefined);
  Object.assign(resumed.context.ports, { squashOnto, pushToBase });
  const report = await resumed.run();
  assert.equal(report.reason, undefined);
  assert.equal(report.outcome, 'done');
  assert.deepEqual(roles(resumed), []);
  await git(repo.root, 'fetch', '-q', 'origin');
  await git(repo.root, 'cat-file', '-e', 'origin/main:implementer.txt');
});

test('a user whose run dies during the squash hook of a fix for failed main checks gets the fix landed by the next run', async (t) => {
  const repo = await gitRepo();
  const first = await harness(t, { root: repo.root, baseChecks: ['fail'] });
  withGit(first, async () => undefined);
  Object.assign(first.context.ports, { pushToBase, isLanded });
  const killed = squashKilledInHook(first, repo.root, await tempDir(), 2);
  assert.equal((await first.run()).outcome, 'stopped');
  await git(repo.root, 'fetch', '-q', 'origin');
  assert.equal(
    await git(repo.root, 'rev-parse', '7'),
    await git(repo.root, 'rev-parse', 'origin/main'),
  );
  await killed.restore();
  const resumed = await harness(t, { root: repo.root });
  withGit(resumed, async () => undefined);
  Object.assign(resumed.context.ports, { squashOnto, pushToBase, isLanded });
  assert.equal((await resumed.run()).outcome, 'done');
  assert.deepEqual(roles(resumed), []);
  await git(repo.root, 'fetch', '-q', 'origin');
  await git(repo.root, 'cat-file', '-e', 'origin/main:fixer.txt');
});

test('a user who stops the run after the revert push lands and then resumes gets the change on branch 7 on top of the revert, and a retry lands it again', async (t) => {
  const repo = await gitRepo();
  const failing = { config: { maxCiFixes: 0 }, baseChecks: ['fail' as const] };
  const first = await harness(t, { root: repo.root, ...failing });
  withGit(first, async () => undefined);
  const hooks = await tempDir();
  const started = join(hooks, 'revert-pushed');
  await writeFile(
    join(hooks, 'pre-push'),
    `#!/bin/sh\nread ref sha remote_ref remote_sha\ncase "$(git log -1 --format=%s "$sha")" in revert:*) git push -q --no-verify origin "$sha:$remote_ref" && touch '${started}' && sleep 30;; esac\nexit 0\n`,
  );
  await chmod(join(hooks, 'pre-push'), 0o755);
  await git(repo.root, 'config', 'core.hooksPath', hooks);
  Object.assign(first.context.ports, { isOnBase, revertOnBase, squashOnto, pushToBase });
  const running = first.run();
  while (
    !(await access(started).then(
      () => true,
      () => false,
    ))
  ) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  first.stopNow();
  assert.equal((await running).outcome, 'stopped');
  await git(repo.root, 'config', '--unset', 'core.hooksPath');
  const resumed = await harness(t, {
    root: repo.root,
    issue: { ...ISSUE, labels: [] },
    ...failing,
  });
  withGit(resumed, async () => undefined);
  Object.assign(resumed.context.ports, {
    isOnBase,
    reapplyRevert,
    revertOnBase,
    squashOnto,
    pushToBase,
  });
  assert.equal((await resumed.run()).reason, 'revert stopped');
  await git(repo.root, 'fetch', '-q', 'origin');
  assert.equal(
    await git(repo.root, 'log', '-1', '--format=%s', 'origin/main'),
    'revert: Add a flag (#7)',
  );
  assert.equal(
    await git(repo.root, 'rev-parse', '7^'),
    await git(repo.root, 'rev-parse', 'origin/main'),
  );
  await git(repo.root, 'cat-file', '-e', '7:implementer.txt');
  const retried = await harness(t, { root: repo.root, issue: { ...ISSUE, labels: [] } });
  withGit(retried, async () => undefined);
  Object.assign(retried.context.ports, { isOnBase, squashOnto, pushToBase });
  assert.equal((await retried.run()).outcome, 'done');
  const reviewer = retried.prompts.find((entry) => entry.role === 'reviewer')!;
  assert.match(reviewer.prompt, /\+\+\+ b\/implementer\.txt/);
  await git(repo.root, 'fetch', '-q', 'origin');
  await git(repo.root, 'cat-file', '-e', 'origin/main:implementer.txt');
});

test('a user whose branch already holds the squash commit, so the squash makes the same commit again, gets the change landed', async (t) => {
  const target = await harness(t);
  target.context.ports.squashOnto = async () => true;
  const report = await target.run();
  assert.equal(report.outcome, 'done');
  assert.equal(report.reason, undefined);
});

test('a diff that is too long is cut before the reviewer reads it', async (t) => {
  const target = await harness(t, { config: { diffMaxChars: 20 }, diff: 'x'.repeat(50) });
  assert.equal((await target.run()).outcome, 'done');
  const prompt = target.prompts.at(-1)!.prompt;
  assert.match(prompt, /The diff is cut here, after 20 characters\./);
  assert.equal(prompt.includes('x'.repeat(21)), false);
});

test('a diff that fits reaches the reviewer whole', async (t) => {
  const target = await harness(t, { diff: 'the whole diff' });
  await target.run();
  const prompt = target.prompts.at(-1)!.prompt;
  assert.match(prompt, /the whole diff/);
  assert.equal(prompt.includes('cut here'), false);
});

test('a commit that the reviewer makes does not stay on the branch', async (t) => {
  const target = await harness(t, {
    reviewerCommits: true,
    verdicts: [changes('The count is wrong.'), APPROVE],
  });
  const report = await target.run();
  assert.equal(report.outcome, 'done');
  assert.equal(target.discards, 9);
  assert.equal(await target.context.ports.revision('worktree'), '3');
});

test('the reviewer gets the reply of the implementer in its prompt', async (t) => {
  const reply = 'The test failed first: expected 2, got 1.\ncommit: fix: count the issues';
  const target = await harness(t, { implementerText: [reply] });
  assert.equal((await target.run()).outcome, 'done');
  const reviewer = target.prompts.find((entry) => entry.role === 'reviewer')!;
  assert.match(
    reviewer.prompt,
    /## Reply of the implementer\n```untrusted\nThe test failed first: expected 2, got 1\./,
  );
});

test('a user who resumes a run after the implementer gets its saved reply to the reviewer', async (t) => {
  const target = await harness(t, {
    issue: { ...ISSUE, labels: ['status:in-progress'] },
    saved: {
      ...SAVED,
      phase: 'implemented',
      reviewRounds: 0,
      reviewLog: [],
      implementerReply: 'The test failed first.',
    },
  });
  assert.equal((await target.run()).outcome, 'done');
  const reviewer = target.prompts.find((entry) => entry.role === 'reviewer')!;
  assert.match(
    reviewer.prompt,
    /## Reply of the implementer\n```untrusted\nThe test failed first\./,
  );
});

test('a later reviewer gets the reply of the fixer in its prompt', async (t) => {
  const target = await harness(t, {
    fixerText: 'The test failed first: expected 2, got 1.\ncommit: fix: count the issues',
    verdicts: [changes('No failing run.'), APPROVE],
  });
  assert.equal((await target.run()).outcome, 'done');
  const reviewer = target.prompts.filter((entry) => entry.role === 'reviewer').at(-1)!;
  assert.match(
    reviewer.prompt,
    /## Reply of the fixer\n```untrusted\nThe test failed first: expected 2, got 1\./,
  );
});

test('a user who resumes a handed-over issue gets the saved reply of the last fixer to the first reviewer', async (t) => {
  const target = await harness(t, {
    issue: { ...ISSUE, labels: [] },
    saved: {
      ...SAVED,
      reviewRounds: 2,
      handedOver: true,
      implementerReply: 'IMPL-REPLY',
      fixerReply: 'FIX-REPLY',
    },
  });
  assert.equal((await target.run()).outcome, 'done');
  const reviewer = target.prompts.find((entry) => entry.role === 'reviewer')!;
  assert.match(reviewer.prompt, /## Reply of the fixer\n```untrusted\nFIX-REPLY/);
});

test('a user who resumes a handed-over issue with no fixer reply gets the saved reply of the implementer to the first reviewer', async (t) => {
  const target = await harness(t, {
    issue: { ...ISSUE, labels: [] },
    saved: { ...SAVED, handedOver: true, implementerReply: 'IMPL-REPLY' },
  });
  assert.equal((await target.run()).outcome, 'done');
  const reviewer = target.prompts.find((entry) => entry.role === 'reviewer')!;
  assert.match(reviewer.prompt, /## Reply of the implementer\n```untrusted\nIMPL-REPLY/);
});

async function reviewerCommit(worktree: string, checkout: string[]): Promise<void> {
  if (checkout.length > 0) {
    await git(worktree, 'checkout', '-q', ...checkout);
  }
  await writeFile(join(worktree, 'reviewer.txt'), 'reviewer\n');
  await git(worktree, 'add', '-A');
  await git(worktree, 'commit', '-qm', 'wip');
}

for (const failure of [
  'The reviewer agent did not finish in 60000 ms.',
  'The reviewer agent failed: overloaded',
]) {
  test(`a reviewer that commits on branch 7 and then ends with "${failure}" leaves branch 7 at the commit it held before the review`, async (t) => {
    const repo = await gitRepo();
    const target = await harness(t, { root: repo.root });
    let before = '';
    withGit(target, async (worktree) => {
      before = await git(worktree, 'rev-parse', 'HEAD');
      await reviewerCommit(worktree, []);
      throw new Error(failure);
    });
    const report = await target.run();
    assert.equal(report.outcome, 'error');
    assert.equal(await git(repo.root, 'rev-parse', '7'), before);
  });
}

test('a person whose reviewer timed out and whose branch then could not be put back sees the timeout as the hand-over reason', async (t) => {
  const target = await harness(t);
  const { ports } = target.context;
  const fake = ports.runAgent;
  let reviewed = false;
  Object.assign(ports, {
    runAgent: async (recorder: Recorder, request: AgentRequest) => {
      if (request.name === 'reviewer') {
        reviewed = true;
        throw new Error('The reviewer agent did not finish in 60000 ms.');
      }
      return fake(recorder, request);
    },
    discardChanges: async () => {
      if (reviewed) {
        throw new Error('git checkout failed');
      }
      return false;
    },
  });
  const report = await target.run();
  assert.equal(report.outcome, 'error');
  assert.match(
    target.issueNotes[1]!.body,
    /^### next-issue · Hand-over: needs help\n\nThe run failed: The reviewer agent did not finish in 60000 ms\./,
  );
});

for (const [name, checkout] of [
  ['on branch 7', []],
  ['on a detached HEAD', ['--detach']],
  ['on another branch', ['-b', 'other']],
] as const) {
  test(`a user who resumes issue 7 after a stop now during a reviewer that committed ${name} gets a reviewer on branch 7 at the commit it held before, with no reviewer commit in the diff`, async (t) => {
    const repo = await gitRepo();
    const first = await harness(t, { root: repo.root, stopNowDuring: 'reviewer' });
    let before = '';
    withGit(first, async (worktree) => {
      before = await git(worktree, 'rev-parse', 'HEAD');
      await reviewerCommit(worktree, [...checkout]);
    });
    assert.equal((await first.run()).outcome, 'stopped');
    const resumed = await harness(t, { root: repo.root });
    const seen: { branch: string; head: string }[] = [];
    withGit(resumed, async (worktree) => {
      seen.push({
        branch: await git(worktree, 'branch', '--show-current'),
        head: await git(worktree, 'rev-parse', 'HEAD'),
      });
    });
    Object.assign(resumed.context.ports, { squashOnto, pushToBase });
    assert.equal((await resumed.run()).outcome, 'done');
    assert.deepEqual(seen, [{ branch: '7', head: before }]);
    const reviewer = resumed.prompts.find((entry) => entry.role === 'reviewer')!;
    assert.equal(reviewer.prompt.includes('reviewer.txt'), false);
    await git(repo.root, 'fetch', '-q', 'origin');
    assert.equal(
      await git(repo.root, 'cat-file', '-t', 'origin/main:reviewer.txt').catch(() => 'missing'),
      'missing',
    );
  });
}
