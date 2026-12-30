import { expect, type TestContext, test } from 'vitest';
import { clones, git } from './clones.mts';
import { APPROVE, changes, harness, ISSUE, type Plan } from './harness.mts';
import { landedFiles, useGit, writeFiles } from './real-git.mts';

const DONE = 'I changed nothing.\ndone: src/flag.mts already reads the flag at line 12.';
const DONE_NOTE =
  '### next-issue · Worker: already done\n\nsrc/flag.mts already reads the flag at line 12.\n\nReview: Good.';

test('a user whose implementer finds the issue already done on the base and whose reviewer agrees gets the issue closed as done with the evidence in a comment', async (t) => {
  const target = await harness(t, {
    commits: [false],
    implementerText: [DONE],
    verdicts: [APPROVE],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.closed).toStrictEqual([7]);
  expect(target.labels.at(-1)!.label).toBe('status:done');
  expect(target.landed).toStrictEqual([]);
  expect(target.issueNotes.at(-1)!.body).toBe(
    '### next-issue · Worker: already done\n\nsrc/flag.mts already reads the flag at line 12.\n\nReview: Good.',
  );
  const review = target.prompts.find((entry) => entry.role === 'reviewer')!.prompt;
  expect(review).toMatch(/already done on the base/);
  expect(review).toMatch(/src\/flag\.mts already reads the flag at line 12\./);
});

test('a user whose issue carries the no-failing-test label and whose implementer finds it already done gets it closed as done with nothing landed', async (t) => {
  const target = await harness(t, {
    issue: { ...ISSUE, labels: ['status:todo', 'no-failing-test'] },
    commits: [false],
    implementerText: [DONE],
    verdicts: [APPROVE],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.closed).toStrictEqual([7]);
  expect(target.landed).toStrictEqual([]);
});

test('a user whose implementer finds the issue already done but whose reviewer disagrees gets the issue handed over with the findings of the reviewer', async (t) => {
  const target = await harness(t, {
    commits: [false],
    implementerText: [DONE],
    verdicts: [changes('The flag is never read.')],
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('already done disputed');
  expect(target.closed).toStrictEqual([]);
  expect(target.labels.at(-1)!.label).toBe('status:needs-human');
  expect(target.issueNotes.at(-1)!.body).toBe(
    '### next-issue · Hand-over: needs help\n\nThe implementer produced no change and said the issue is already done: src/flag.mts already reads the flag at line 12.\n\nThe reviewer disagreed:\n\n- The flag is never read.',
  );
});

test('a user whose implementer finds the issue already done but whose reviewer gives no verdict gets the issue handed over', async (t) => {
  const target = await harness(t, { commits: [false], implementerText: [DONE], verdicts: [] });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('already done disputed');
  expect(target.closed).toStrictEqual([]);
  expect(target.issueNotes.at(-1)!.body).toMatch(/The reviewer gave no verdict\.$/);
});

test('an implementer that asks questions and also says the issue is done gets its questions handed over and no review', async (t) => {
  const target = await harness(t, {
    implementerText: [`question: 1. Which flag? a) x b) y. I recommend a.\n${DONE}`],
  });
  const report = await target.run();
  expect(report.reason).toBe('questions');
  expect(target.closed).toStrictEqual([]);
  expect(target.prompts.every((entry) => entry.role !== 'reviewer')).toBeTruthy();
});

test('a user whose ready parent issue is blocked by its sub-issues gets it skipped while one is open and closed as done once they have all landed', async (t) => {
  const plan: Plan = {
    blockers: ['#8'],
    commits: [false],
    implementerText: ['done: every sub-issue has landed on the base.'],
  };
  const target = await harness(t, plan);
  expect((await target.run()).outcome).toBe('skipped');
  expect(target.closed).toStrictEqual([]);
  plan.blockers = [];
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.closed).toStrictEqual([7]);
  expect(target.labels.at(-1)!.label).toBe('status:done');
});

test('a user whose worker is killed while it posts the already done comment gets the next run to post the comment and close the issue as done with no second review', async (t) => {
  const first = await harness(t, {
    commits: [false],
    implementerText: [DONE],
    verdicts: [APPROVE],
  });
  let posted = (): void => undefined;
  const posting = new Promise<void>((resolve) => {
    posted = resolve;
  });
  first.context.ports.commentOnIssue = async () => {
    posted();
    return new Promise(() => undefined);
  };
  void first.run();
  await posting;
  const resumed = await harness(t, { root: first.context.repo.root });
  const report = await resumed.run();
  expect(report.outcome).toBe('done');
  expect(resumed.closed).toStrictEqual([7]);
  expect(resumed.prompts).toStrictEqual([]);
  expect(resumed.issueNotes).toStrictEqual([{ number: 7, body: DONE_NOTE }]);
});

async function doneThenReviewer(
  t: TestContext,
  plan: Plan,
  reviewer: (worktree: string) => Promise<void>,
): Promise<{ root: string; other: string; outcome: string }> {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const first = await harness(t, { root: repo.root, implementerText: [DONE], ...plan });
  const { ports } = first.context;
  const fake = ports.runAgent;
  useGit(first, async () => undefined);
  const real = ports.runAgent;
  ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer' || request.name === 'qa') {
      return fake(recorder, request);
    }
    if (request.name !== 'reviewer') {
      return real(recorder, request);
    }
    await writeFiles(request.cwd, { 'a.txt': 'reviewer\n', 'reviewer.txt': 'reviewer\n' });
    await git(request.cwd, 'add', 'reviewer.txt');
    await git(request.cwd, 'commit', '-q', '-m', 'reviewer');
    await reviewer(request.cwd);
    return real(recorder, request);
  };
  const { outcome } = await first.run();
  return { root: repo.root, other, outcome };
}

test('a person who retries an issue after its already done reviewer edited and committed files and then timed out, and puts the branch back, gets only the change of the next implementer landed', async (t) => {
  let worktree = '';
  const { root, other, outcome } = await doneThenReviewer(t, {}, async (cwd) => {
    worktree = cwd;
    throw new Error('The reviewer agent did not finish in 60000 ms.');
  });
  expect(outcome).toBe('needs-human');
  await git(worktree, 'reset', '-q', '--hard', 'HEAD~1');
  const retry = await harness(t, { root, issue: { ...ISSUE, labels: [] } });
  useGit(retry, async () => undefined);
  expect((await retry.run()).outcome).toBe('done');
  expect(await landedFiles(other)).toStrictEqual({
    'a.txt': 'a.txt',
    'implementer.txt': 'implementer',
  });
});

test('a user who resumes an issue after a stop now during the already done reviewer that edited and committed files gets only the change of the next implementer landed', async (t) => {
  const { root, other, outcome } = await doneThenReviewer(
    t,
    { stopNowDuring: 'reviewer' },
    async () => undefined,
  );
  expect(outcome).toBe('stopped');
  const resumed = await harness(t, {
    root,
    issue: { ...ISSUE, labels: ['status:in-progress'] },
  });
  useGit(resumed, async () => undefined);
  expect((await resumed.run()).outcome).toBe('done');
  expect(await landedFiles(other)).toStrictEqual({
    'a.txt': 'a.txt',
    'implementer.txt': 'implementer',
  });
});

test('a person who adds the no-failing-test label after a QA tests pass hand-over, and whose implementer finds the issue already done, gets the QA tests reviewed and landed', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const first = await harness(t, {
    root: repo.root,
    qaText: 'commit: test: cover the flag',
    checkCodes: [0],
  });
  useGit(first, async () => undefined);
  expect((await first.run()).reason).toBe('QA tests pass');
  const retry = await harness(t, {
    root: repo.root,
    issue: { ...ISSUE, labels: ['status:todo', 'no-failing-test'] },
    implementerText: [DONE],
    verdicts: [APPROVE],
  });
  const fake = retry.context.ports.runAgent;
  useGit(retry, async () => undefined);
  retry.context.ports.runAgent = fake;
  expect((await retry.run()).outcome).toBe('done');
  expect(await landedFiles(other)).toStrictEqual({ 'a.txt': 'a.txt', 'qa.txt': 'qa' });
});

test('a user whose already done issue fails to close after its note was posted gets the note posted only once when the answered issue is resumed and closed as done', async (t) => {
  const first = await harness(t, {
    commits: [false],
    implementerText: [DONE],
    verdicts: [APPROVE],
  });
  first.context.ports.closeIssue = async () => {
    throw new Error('gh: HTTP 502');
  };
  expect((await first.run()).outcome).toBe('error');
  const doneNotes = first.issueNotes.filter((note) => note.body === DONE_NOTE);
  expect(doneNotes).toStrictEqual([{ number: 7, body: DONE_NOTE }]);
  const resumed = await harness(t, {
    root: first.context.repo.root,
    issue: { ...ISSUE, labels: [] },
    thread: doneNotes.map(({ body }) => ({ author: 'maintainer', body })),
    commits: [false],
    implementerText: [DONE],
    verdicts: [APPROVE],
  });
  expect((await resumed.run()).outcome).toBe('done');
  expect(resumed.closed).toStrictEqual([7]);
  expect(resumed.issueNotes.filter((note) => note.body === DONE_NOTE)).toStrictEqual([]);
});

test('a user whose worker stops after it marks the already done issue as closing and before it posts the note gets the note posted when the next run closes the issue', async (t) => {
  const first = await harness(t, {
    commits: [false],
    implementerText: [DONE],
    verdicts: [APPROVE],
  });
  first.context.ports.commentOnIssue = async () => {
    first.stopNow();
    throw new Error('The run stopped.');
  };
  expect((await first.run()).outcome).toBe('stopped');
  expect((await first.state())?.closing).toBe(true);
  const resumed = await harness(t, { root: first.context.repo.root });
  expect((await resumed.run()).outcome).toBe('done');
  expect(resumed.closed).toStrictEqual([7]);
  expect(resumed.prompts).toStrictEqual([]);
  expect(resumed.issueNotes).toStrictEqual([{ number: 7, body: DONE_NOTE }]);
});

test('a maintainer who blocks an issue during its already done review sees it stay open without a done label, and gets it closed by a later run once the block is removed', async (t) => {
  const plan: Plan = { commits: [false], implementerText: [DONE], verdicts: [APPROVE] };
  const first = await harness(t, plan);
  const { ports } = first.context;
  const runAgent = ports.runAgent;
  ports.runAgent = async (recorder, request) => {
    if (request.name === 'reviewer') {
      plan.viewedLabels = ['status:in-progress', 'status:blocked'];
    }
    return runAgent(recorder, request);
  };

  expect((await first.run()).outcome).toBe('skipped');
  expect(first.closed).toStrictEqual([]);
  expect(first.labels.map(({ label }) => label)).not.toContain('status:done');
  expect(first.issueNotes.filter((note) => note.body === DONE_NOTE)).toStrictEqual([]);
  expect(await first.state()).toBeDefined();

  const resumed = await harness(t, {
    root: first.context.repo.root,
    issue: { ...ISSUE, labels: ['status:in-progress'] },
    commits: [false],
    implementerText: [DONE],
    verdicts: [APPROVE],
  });
  expect((await resumed.run()).outcome).toBe('done');
  expect(resumed.closed).toStrictEqual([7]);
  expect(resumed.landed).toStrictEqual([]);
});

test('a maintainer who closes an issue during its already done review sees it skipped as closed without a done note or done label', async (t) => {
  const plan: Plan = { commits: [false], implementerText: [DONE], verdicts: [APPROVE] };
  const target = await harness(t, plan);
  const { ports } = target.context;
  const runAgent = ports.runAgent;
  ports.runAgent = async (recorder, request) => {
    if (request.name === 'reviewer') {
      plan.closed = [ISSUE];
    }
    return runAgent(recorder, request);
  };

  expect(await target.run()).toMatchObject({ outcome: 'skipped', reason: 'closed' });
  expect(target.labels.map(({ label }) => label)).not.toContain('status:done');
  expect(target.issueNotes.filter((note) => note.body === DONE_NOTE)).toStrictEqual([]);
  expect(await target.state()).toBeUndefined();
});
