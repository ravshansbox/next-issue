import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type TestContext, test, vi } from 'vitest';
import { HookError } from '../src/shared/git-commit.mts';
import { readState } from '../src/shared/state.mts';
import { agentHeading } from '../src/shared/text.mts';
import { processIssue } from '../src/worker/pipeline.mts';
import { clones, git } from './clones.mts';
import { APPROVE, harness, type Harness, ISSUE, type Plan, roles } from './harness.mts';
import { useGit } from './real-git.mts';

const REVIEWED_AGAIN = ['qa', 'implementer', 'reviewer', 'fixer', 'reviewer'];

function rolesAtEachPush(target: Harness): string[][] {
  const pushes: string[][] = [];
  const pushToBase = target.context.ports.pushToBase;
  target.context.ports.pushToBase = async (...args) => {
    pushes.push(roles(target));
    return pushToBase(...args);
  };
  return pushes;
}

function failSquashHookOnce(target: Harness): void {
  const squashOnto = target.context.ports.squashOnto;
  let failed = false;
  target.context.ports.squashOnto = async (...args) => {
    if (!failed) {
      failed = true;
      throw new HookError('commitlint: subject may not be empty');
    }
    return squashOnto(...args);
  };
}

const REPAIRS: Array<[string, Plan, (target: Harness) => void]> = [
  ['fails a local check', { checkCodes: [0, 1] }, () => undefined],
  ['conflicts with the base', { merges: [['src/a.ts']] }, () => undefined],
  ['fails the format command', { formatCodes: [0, 1] }, () => undefined],
  ['fails a git hook', {}, failSquashHookOnce],
];

for (const [problem, plan, arrange] of REPAIRS) {
  test(`a user whose approved change ${problem} gets the change of the fixer reviewed again before the push to the base branch`, async (t) => {
    const target = await harness(t, plan);
    arrange(target);
    const pushes = rolesAtEachPush(target);
    const report = await target.run();
    expect(report.outcome).toBe('done');
    expect(pushes).toStrictEqual([REVIEWED_AGAIN]);
  });
}

const AFTER_LAST_PRE_APPROVAL_ROUND: Array<[string, Plan]> = [
  ['fails a local check', { checkCodes: [0, 1] }],
  ['conflicts with the base', { merges: [['src/a.ts']] }],
];

for (const [problem, plan] of AFTER_LAST_PRE_APPROVAL_ROUND) {
  test(`a user whose change approved in the last pre-approval round ${problem} gets the change of the fixer reviewed again and landed`, async (t) => {
    const target = await harness(t, { ...plan, config: { maxPreApprovalReviewRounds: 1 } });
    const pushes = rolesAtEachPush(target);
    const report = await target.run();
    expect(report.outcome, report.reason).toBe('done');
    expect(pushes).toStrictEqual([REVIEWED_AGAIN]);
  });
}

test('a user whose change is approved again after each merge conflict gets the full post-approval allowance every time', async (t) => {
  const target = await harness(t, {
    config: { maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 1 },
    merges: [['src/a.ts'], ['src/b.ts']],
  });
  const report = await target.run();
  expect(report.outcome, report.reason).toBe('done');
  expect(roles(target)).toStrictEqual([...REVIEWED_AGAIN, 'fixer', 'reviewer']);
});

test('a user who stops the run after a fixer commits to an approved change gets that change reviewed by the next run before it lands', async (t) => {
  const first = await harness(t, { checkCodes: [0, 1] });
  const commentOnIssue = first.context.ports.commentOnIssue;
  first.context.ports.commentOnIssue = async (repo, issue, body) => {
    if (body.includes('fixed local checks')) {
      first.stopNow();
      throw new Error('The run stopped.');
    }
    return commentOnIssue(repo, issue, body);
  };
  expect((await first.run()).outcome).toBe('stopped');
  expect(first.landed).toStrictEqual([]);
  const saved = (await first.state())!;
  const next = await harness(t, {
    root: first.context.repo.root,
    issue: { ...ISSUE, labels: ['status:in-review'] },
    head: Number(saved.branchHead),
  });
  const pushes = rolesAtEachPush(next);
  expect((await next.run()).outcome).toBe('done');
  expect(pushes).toStrictEqual([['reviewer']]);
});

const HOOK_FIXES: Array<[string, string[], (worktree: string) => Promise<unknown>]> = [
  [
    'edits a file gets that edit reviewed again',
    REVIEWED_AGAIN,
    (worktree) => writeFile(join(worktree, 'hook-fix.txt'), 'fixed\n'),
  ],
  [
    'changes no file sees the change land with no second review',
    ['qa', 'implementer', 'reviewer', 'fixer'],
    async () => undefined,
  ],
];

for (const [outcome, expected, fix] of HOOK_FIXES) {
  test(`a user whose git hook fails once on an approved change and whose fixer ${outcome}`, async (t) => {
    const { repo } = await clones();
    await git(repo.root, 'config', 'user.name', 't');
    await git(repo.root, 'config', 'user.email', 't@t');
    const marker = join(repo.root, '.git', 'fail-once');
    await writeFile(
      join(repo.root, '.git', 'hooks', 'pre-commit'),
      `#!/bin/sh\nif test -f '${marker}'; then rm '${marker}'; exit 1; fi\n`,
      { mode: 0o755 },
    );
    const target = await harness(t, { root: repo.root });
    useGit(target, fix);
    const runAgent = target.context.ports.runAgent;
    let armed = false;
    target.context.ports.runAgent = async (recorder, request) => {
      if (request.name === 'reviewer' && !armed) {
        armed = true;
        await writeFile(marker, '');
      }
      return runAgent(recorder, request);
    };
    const pushes = rolesAtEachPush(target);
    const report = await target.run();
    expect(report.outcome, report.reason).toBe('done');
    expect(pushes).toStrictEqual([expected]);
  });
}

async function commitWhileWaitingToLand(t: TestContext, plan: Plan) {
  const target = await harness(t, plan);
  const { ports, repo } = target.context;
  const steps: string[] = [];
  let waitingWorktree = '';
  const runAgent = ports.runAgent;
  ports.runAgent = async (recorder, request) => {
    const issue = /# Issue #(\d+)/.exec(request.prompt)?.[1];
    if (request.name === 'reviewer') {
      steps.push(`review #${issue}`);
      if (issue === '8') {
        waitingWorktree = request.cwd;
      }
    }
    return runAgent(recorder, request);
  };
  const pushToBase = ports.pushToBase;
  ports.pushToBase = async (worktree, ...args) => {
    steps.push(worktree === waitingWorktree ? 'push #8' : 'push #7');
    return pushToBase(worktree, ...args);
  };
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let waiting = (): void => undefined;
  const holding = new Promise<void>((resolve) => {
    waiting = resolve;
  });
  const waitForCiChecks = ports.waitForCiChecks;
  let waits = 0;
  ports.waitForCiChecks = async (...args) => {
    waits += 1;
    if (waits === 1) {
      waiting();
      await held;
    }
    return waitForCiChecks(...args);
  };
  const first = processIssue(target.context, ISSUE);
  await holding;
  const second = processIssue(target.context, { ...ISSUE, number: 8 });
  await vi.waitFor(async () => expect((await readState(repo, 8))?.phase).toBe('approved'));
  await ports.commitAll(waitingWorktree, 'person commit');
  release();
  const [, report] = await Promise.all([first, second]);
  return { report, steps };
}

test('a user who adds a commit to an approved issue while it waits for the landing lock gets that commit reviewed before the push to the base branch', async (t) => {
  const { report, steps } = await commitWhileWaitingToLand(t, {
    config: { maxPreApprovalReviewRounds: 2, maxPostApprovalReviewRounds: 2 },
    verdicts: [APPROVE, APPROVE, APPROVE],
  });
  expect(report.outcome, report.reason).toBe('done');
  expect(steps).toStrictEqual(['review #7', 'push #7', 'review #8', 'review #8', 'push #8']);
});

test('a user who adds a commit to an approved issue waiting to land after its last pre-approval round gets that commit reviewed before the push', async (t) => {
  const { report, steps } = await commitWhileWaitingToLand(t, {
    config: { maxPreApprovalReviewRounds: 1 },
    verdicts: [APPROVE, APPROVE, APPROVE],
  });
  expect(report.outcome, report.reason).toBe('done');
  expect(steps).toStrictEqual(['review #7', 'push #7', 'review #8', 'review #8', 'push #8']);
});

async function commitWhilePostingApproval(t: TestContext, plan: Plan) {
  const target = await harness(t, plan);
  const { ports } = target.context;
  let worktree = '';
  const runAgent = ports.runAgent;
  ports.runAgent = async (recorder, request) => {
    if (request.name === 'reviewer') {
      worktree = request.cwd;
    }
    return runAgent(recorder, request);
  };
  const commentOnIssue = ports.commentOnIssue;
  let committed = false;
  ports.commentOnIssue = async (repo, issue, body) => {
    if (!committed && body.startsWith(agentHeading('Review', 'approved'))) {
      committed = true;
      await ports.commitAll(worktree, 'person commit');
    }
    return commentOnIssue(repo, issue, body);
  };
  const pushes = rolesAtEachPush(target);
  const report = await target.run();
  return { target, report, pushes };
}

test('a user who adds a commit while the approving verdict is posted gets that commit reviewed before the push to the base branch', async (t) => {
  const { report, pushes } = await commitWhilePostingApproval(t, {
    config: { maxPreApprovalReviewRounds: 2, maxPostApprovalReviewRounds: 2 },
    verdicts: [APPROVE, APPROVE],
  });
  expect(report.outcome, report.reason).toBe('done');
  expect(pushes).toStrictEqual([['qa', 'implementer', 'reviewer', 'reviewer']]);
});

test('a user who adds a commit while the verdict of the last pre-approval round is posted gets that commit reviewed before the push', async (t) => {
  const { report, pushes } = await commitWhilePostingApproval(t, {
    config: { maxPreApprovalReviewRounds: 1 },
    verdicts: [APPROVE, APPROVE],
  });
  expect(report.outcome, report.reason).toBe('done');
  expect(pushes).toStrictEqual([['qa', 'implementer', 'reviewer', 'reviewer']]);
});
