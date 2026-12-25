import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type TestContext, test } from 'vitest';
import type { AgentRequest } from '../src/worker/agents.mts';
import type { Config } from '../src/shared/config.mts';
import { commitAll, HookError } from '../src/shared/git-commit.mts';
import { pushToBase, squashOnto } from '../src/worker/git-land.mts';
import { abortMerge, commitMerge, holdMerge, startMerge } from '../src/worker/git-merge.mts';
import {
  currentBranch,
  diff,
  discardChanges,
  isDirty,
  latestSubject,
  revision,
  setAside,
} from '../src/shared/git.mts';
import type { Recorder } from '../src/worker/observe.mts';
import type { IssueReport } from '../src/shared/summary.mts';
import { addWorktree, findWorktree, removeWorktree } from '../src/shared/worktree.mts';
import { clones, commit, git } from './clones.mts';
import { type Harness, harness, ISSUE, roles } from './harness.mts';

test('a user whose base branch moved without a conflict gets the base merged with no agent and no check fix spent', async (t) => {
  const target = await harness(t, { merges: [[]] });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(report.ciFixes).toBe(0);
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer']);
  expect(target.messages.at(-1)!).toMatch(/^fix: work on #7 \(#7\)$/);
});

test('a user whose base branch moved without a conflict gets no conflicts logged', async (t) => {
  const target = await harness(t, { merges: [[]] });
  await target.run();
  expect(target.events.some((record) => record.kind === 'rebase.conflicts')).toBe(false);
});

test('a user whose change conflicts with the base branch gets the fixer to resolve it from the check budget, and the change landed', async (t) => {
  const target = await harness(t, { merges: [['src/a.ts', 'README.md']] });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(report.ciFixes).toBe(1);
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer', 'fixer', 'reviewer']);
  const fixer = target.prompts.find((entry) => entry.role === 'fixer')!.prompt;
  expect(fixer).toMatch(/src\/a\.ts\nREADME\.md/);
  expect(fixer).toMatch(/conflict markers/);
  expect(target.landed.length).toBe(1);
});

test('a user whose change conflicts with the base branch after the check budget is used up gets the issue handed over with nothing landed', async (t) => {
  const target = await harness(t, { config: { maxCiFixes: 0 }, merges: [['src/a.ts']] });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('merge conflict');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer']);
  expect(target.mergeAborts).toStrictEqual(['1']);
  expect(target.landed).toStrictEqual([]);
  expect(target.comments.at(-1)!).toMatch(/conflicts with main, and the limit of 0 check fixes/);
});

test('a user whose fixer leaves the conflict unresolved gets the issue handed over and the merge undone', async (t) => {
  const target = await harness(t, { merges: [['src/a.ts']], mergeResolved: false });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('merge conflict');
  expect(report.ciFixes).toBe(1);
  expect(target.mergeAborts).toStrictEqual(['1']);
  expect(target.landed).toStrictEqual([]);
  expect(target.comments.at(-1)!).toMatch(/left the conflict with main unresolved/);
});

test('a user whose fixer fails while it resolves a conflict gets the merge undone and the check fix counted', async (t) => {
  const target = await harness(t, { merges: [['src/a.ts']], fixerThrows: true });
  const report = await target.run();
  expect(report.outcome).toBe('error');
  expect(report.reason!).toMatch(/the fixer timed out/);
  expect(target.mergeAborts).toStrictEqual(['1']);
  expect((await target.state())?.ciFixes).toBe(1);
});

test('a user whose resolved merge fails a commit hook gets the hook output to the fixer and the change landed with its own subject', async (t) => {
  const target = await harness(t, {
    merges: [['src/a.ts']],
    mergeHook: 'commitlint: subject may not be empty',
    fixerText: ['', 'commit: chore: merge the base'],
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(target.messages[1]!).toMatch(/^chore: merge origin\/main \(#7\)$/);
  expect(target.messages[2]!).toMatch(/^chore: merge the base \(#7\)$/);
  expect(target.messages.at(-1)!).toMatch(/^fix: work on #7 \(#7\)$/);
  const fixes = target.prompts.filter((entry) => entry.role === 'fixer');
  expect(fixes.at(-1)!.prompt).toMatch(/commitlint: subject may not be empty/);
});

test('a user who resumes an issue whose squash failed after a merge of the base gets the change landed with its own subject', async (t) => {
  const failed = await harness(t, { config: { maxCommitFixes: 0 }, merges: [[]] });
  failed.context.ports.squashOnto = async () => {
    throw new HookError('commitlint: subject may not be empty');
  };
  const report = await failed.run();
  expect(report.outcome).toBe('error');
  expect(failed.messages.at(-1)!).toMatch(/^chore: merge origin\/main \(#7\)$/);
  expect((await failed.state())?.title).toBe('fix: work on #7');
  const body = failed.issueNotes.at(-1)!.body;
  const answered = await harness(t, {
    issue: { ...ISSUE, labels: ['status:needs-human'] },
    saved: await failed.state(),
    thread: [
      { author: 'bot', body },
      { author: 'owner', body: 'Fixed the hook, take it.' },
    ],
    writers: ['owner', 'bot'],
  });
  const resumed = await answered.run();
  expect(resumed.outcome).toBe('done');
  expect(answered.messages.at(-1)!).toMatch(/^fix: work on #7 \(#7\)$/);
});

type Fixer = (worktree: string) => Promise<unknown>;

type Change = (cwd: string) => Promise<unknown>;

type Conflict = { start?: Change; branch: Change; base: Change };

const TEXT_CONFLICT: Conflict = {
  branch: (worktree) => writeFile(join(worktree, 'a.txt'), 'branch\n'),
  base: async (other) => {
    await writeFile(join(other, 'a.txt'), 'base\n');
    await writeFile(join(other, 'b.txt'), 'base\n');
  },
};

const REAL_GIT = {
  abortMerge,
  addWorktree,
  commitAll,
  commitMerge,
  diff,
  discardChanges,
  findWorktree,
  holdMerge,
  isDirty,
  latestSubject,
  pushToBase,
  removeWorktree,
  revision,
  setAside,
  squashOnto,
  startMerge,
};

async function realMerge(
  t: TestContext,
  fixer: Fixer,
  conflict: Conflict = TEXT_CONFLICT,
  config: Partial<Config> = {},
): Promise<{ target: Harness; base: string }> {
  const { repo, other } = await clones();
  if (conflict.start !== undefined) {
    await conflict.start(other);
    await git(other, 'add', '-A');
    await git(other, 'commit', '-q', '-m', 'start');
    await git(other, 'push', '-q', 'origin', 'main');
    await git(repo.root, 'fetch', '-q', 'origin');
    await git(repo.root, 'reset', '-q', '--hard', 'origin/main');
  }
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const target = await harness(t, { root: repo.root, config });
  const { ports } = target.context;
  const fake = ports.runAgent;
  Object.assign(ports, {
    ...REAL_GIT,
    runAgent: async (recorder: Recorder, request: AgentRequest) => {
      if (request.name === 'implementer') {
        await conflict.branch(request.cwd);
        await conflict.base(other);
        await git(other, 'add', '-A');
        await git(other, 'commit', '-q', '-m', 'base');
        await git(other, 'push', '-q', 'origin', 'main');
      }
      if (request.name === 'fixer') {
        await fixer(request.cwd);
      }
      return fake(recorder, request);
    },
  });
  return { target, base: other };
}

async function remoteMain(base: string): Promise<string> {
  await git(base, 'fetch', '-q', 'origin');
  return git(base, 'rev-parse', 'origin/main');
}

for (const [ending, failure] of [
  ['returns', undefined],
  ['then fails', new Error('the connection to the model was reset')],
] as const) {
  test(`a user whose conflict fixer commits the merge and ${ending} gets a hand-over with the merge commit intact`, async (t) => {
    let worktree = '';
    let head = '';
    const { target, base } = await realMerge(t, async (cwd) => {
      worktree = cwd;
      await git(cwd, 'commit', '-qam', 'merge');
      head = await revision(cwd);
      if (failure !== undefined) {
        throw failure;
      }
    });
    const report = await target.run();
    const before = await git(base, 'rev-parse', 'HEAD');
    expect(report.outcome).toBe('needs-human');
    expect(report.reason).toBe('agent changed HEAD');
    if (failure !== undefined) {
      expect(target.comments.at(-1)).toContain(failure.message);
    }
    expect(await revision(worktree)).toBe(head);
    expect(target.pushed.length).toBe(1);
    expect(await remoteMain(base)).toBe(before);
  });
}

test('a user whose base branch moves while the fixer resolves a conflict gets the change landed on top of the moved base with its changes kept', async (t) => {
  const { target, base } = await realMerge(t, async (worktree) => {
    await writeFile(join(worktree, 'a.txt'), 'branch and base\n');
    await git(worktree, 'add', 'a.txt');
    await commit(base, 'd.txt');
    await git(base, 'push', '-q', 'origin', 'main');
    await git(worktree, 'fetch', '-q', 'origin');
  });
  const report = await target.run();
  const moved = await git(base, 'rev-parse', 'HEAD');
  expect(report.reason).toBe(undefined);
  expect(report.outcome).toBe('done');
  const landed = await remoteMain(base);
  expect(await git(base, 'rev-parse', `${landed}^`)).toBe(moved);
  expect(await git(base, 'show', `${landed}:d.txt`)).toBe('d.txt');
  expect(await git(base, 'show', `${landed}:a.txt`)).toBe('branch and base');
});

test('a user who stops now while the fixer resolves a conflict of an approved change gets it reviewed again and landed by the next run', async (t) => {
  let stopped: Harness | undefined;
  const { target, base } = await realMerge(t, async (worktree) => {
    await writeFile(join(worktree, 'a.txt'), 'branch and base\n');
    await git(worktree, 'add', 'a.txt');
    stopped!.stopNow();
    throw new Error('The run stopped.');
  });
  stopped = target;
  expect((await target.run()).outcome).toBe('stopped');
  const resumed = await harness(t, { root: target.context.repo.root });
  const { ports } = resumed.context;
  const fake = ports.runAgent;
  Object.assign(ports, {
    ...REAL_GIT,
    runAgent: async (recorder: Recorder, request: AgentRequest) => {
      await writeFile(join(request.cwd, 'a.txt'), 'branch and base\n');
      return fake(recorder, request);
    },
  });
  const report = await resumed.run();
  expect(report.reason).toBe(undefined);
  expect(report.outcome).toBe('done');
  expect(roles(resumed)).toStrictEqual(['fixer', 'reviewer']);
  expect(await git(base, 'show', `${await remoteMain(base)}:a.txt`)).toBe('branch and base');
});

test('a user who stops now while the fixer resolves a conflict with the last check fix gets the check fix back, and the next run resolves the conflict and lands the change', async (t) => {
  let stopped: Harness | undefined;
  const config = { maxCiFixes: 1 };
  const { target, base } = await realMerge(
    t,
    async () => {
      stopped!.stopNow();
      throw new Error('The run stopped.');
    },
    TEXT_CONFLICT,
    config,
  );
  stopped = target;
  expect((await target.run()).outcome).toBe('stopped');
  expect((await target.state())?.ciFixes).toBe(0);
  const resumed = await harness(t, { root: target.context.repo.root, config });
  const { ports } = resumed.context;
  const fake = ports.runAgent;
  Object.assign(ports, {
    ...REAL_GIT,
    runAgent: async (recorder: Recorder, request: AgentRequest) => {
      await writeFile(join(request.cwd, 'a.txt'), 'branch and base\n');
      await git(request.cwd, 'add', 'a.txt');
      return fake(recorder, request);
    },
  });
  const report = await resumed.run();
  expect(report.reason).toBe(undefined);
  expect(report.outcome).toBe('done');
  expect(report.ciFixes).toBe(1);
  expect(roles(resumed)).toStrictEqual(['fixer', 'reviewer']);
  expect(await git(base, 'show', `${await remoteMain(base)}:a.txt`)).toBe('branch and base');
});

const MARKERLESS: Array<[string, Conflict, string]> = [
  [
    'whose base deletes a file that the branch changes',
    {
      start: (other) => writeFile(join(other, 'gone.txt'), 'start\n'),
      branch: (worktree) => writeFile(join(worktree, 'gone.txt'), 'branch\n'),
      base: (other) => rm(join(other, 'gone.txt')),
    },
    'gone.txt',
  ],
  [
    'whose base and branch both change a binary file',
    {
      start: (other) => writeFile(join(other, 'img.bin'), Buffer.from([0, 1, 2])),
      branch: (worktree) => writeFile(join(worktree, 'img.bin'), Buffer.from([0, 3, 4])),
      base: (other) => writeFile(join(other, 'img.bin'), Buffer.from([0, 5, 6])),
    },
    'img.bin',
  ],
  [
    'whose branch deletes a file that the base changes',
    {
      start: (other) => writeFile(join(other, 'kept.txt'), 'start\n'),
      branch: (worktree) => rm(join(worktree, 'kept.txt')),
      base: (other) => writeFile(join(other, 'kept.txt'), 'base\n'),
    },
    'kept.txt',
  ],
];

const ISSUE_BRANCH = String(ISSUE.number);

for (const [who, conflict, file] of MARKERLESS) {
  test(`a user ${who} gets the merge undone, the issue handed over with no fixer run and nothing pushed`, async (t) => {
    const { target, base } = await realMerge(
      t,
      (worktree) => git(worktree, 'commit', '-qam', 'merge'),
      conflict,
    );
    const report = await target.run();
    const before = await git(base, 'rev-parse', 'HEAD');
    expect(report.outcome).toBe('needs-human');
    expect(report.reason).toBe('merge conflict');
    expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer']);
    expect(await remoteMain(base)).toBe(before);
    const root = target.context.repo.root;
    expect(await findWorktree(target.context.repo, ISSUE.number, ISSUE_BRANCH)).toBe(undefined);
    expect((await git(root, 'rev-list', '--parents', '-1', ISSUE_BRANCH)).split(' ').length).toBe(
      2,
    );
    expect(
      await git(root, 'merge-base', '--is-ancestor', before, ISSUE_BRANCH).catch(() => 'not held'),
    ).toBe('not held');
    expect(target.comments.at(-1)!).toMatch(/no conflict marker/);
    expect(target.comments.at(-1)?.includes(file)).toBeTruthy();
  });
}

type Answered = {
  target: Harness;
  base: string;
  before: string;
  report: IssueReport;
  seen: { baseAtReview?: string };
};

async function answerHandOver(
  t: TestContext,
  conflict: Conflict,
  answer: string | undefined,
  fixer: Fixer,
): Promise<Answered> {
  const first = await realMerge(t, async () => undefined, {
    ...conflict,
    branch: async (worktree) => {
      await conflict.branch(worktree);
      await writeFile(join(worktree, 'feature.txt'), 'feature\n');
    },
  });
  expect((await first.target.run()).reason).toBe('merge conflict');
  const { base } = first;
  const before = await remoteMain(base);
  const question = first.target.issueNotes.at(-1)!.body;
  const target = await harness(t, {
    root: first.target.context.repo.root,
    issue:
      answer === undefined ? ISSUE : { ...ISSUE, labels: ['status:todo', 'status:needs-human'] },
    saved: await first.target.state(),
    thread: [
      { author: 'bot', body: question },
      ...(answer === undefined ? [] : [{ author: 'owner', body: answer }]),
    ],
    writers: ['owner', 'bot'],
  });
  const seen: Answered['seen'] = {};
  const { ports } = target.context;
  const fake = ports.runAgent;
  Object.assign(ports, {
    ...REAL_GIT,
    runAgent: async (recorder: Recorder, request: AgentRequest) => {
      if (request.name === 'fixer') {
        await fixer(request.cwd);
      }
      if (request.name === 'reviewer') {
        seen.baseAtReview = await remoteMain(base);
      }
      return fake(recorder, request);
    },
  });
  return { target, base, before, report: await target.run(), seen };
}

const KEEP: Record<string, [string, Fixer]> = {
  'gone.txt': ['branch', (worktree) => writeFile(join(worktree, 'gone.txt'), 'branch\n')],
  'img.bin': [
    '\u0000\u0003\u0004',
    (worktree) => writeFile(join(worktree, 'img.bin'), Buffer.from([0, 3, 4])),
  ],
  'kept.txt': ['base', (worktree) => writeFile(join(worktree, 'kept.txt'), 'base\n')],
};

for (const [who, conflict, file] of MARKERLESS) {
  test(`a user ${who} and who answers the hand-over sees the fixer get the answer and the change land after a review`, async (t) => {
    const [content, fixer] = KEEP[file]!;
    const answer = `Keep ${file}.`;
    const { target, base, before, report, seen } = await answerHandOver(t, conflict, answer, fixer);
    expect(target.comments.filter((body) => body.includes('needs help'))).toStrictEqual([]);
    expect(roles(target)).toStrictEqual(['fixer', 'reviewer']);
    const prompt = target.prompts[0]!.prompt;
    expect(prompt).toContain(answer);
    expect(prompt).toMatch(/no conflict marker/);
    expect(prompt).toContain(file);
    expect(seen.baseAtReview).toBe(before);
    expect(report.reason).toBe(undefined);
    expect(report.outcome).toBe('done');
    expect(report.ciFixes).toBe(1);
    expect(await git(base, 'show', `${await remoteMain(base)}:${file}`)).toBe(content);
  });
}

for (const [who, conflict, file] of MARKERLESS) {
  test(`a user ${who} and who answers the hand-over with a deletion sees the change land without the file`, async (t) => {
    const { base, report } = await answerHandOver(t, conflict, `Delete ${file}.`, (worktree) =>
      rm(join(worktree, file), { force: true }),
    );
    expect(report.reason).toBe(undefined);
    expect(report.outcome).toBe('done');
    const names = await git(base, 'ls-tree', '--name-only', await remoteMain(base));
    expect(names.split('\n')).not.toContain(file);
  });
}

test('a user who answers a hand-over about a text conflict and a deleted file sees the fixer told that only the deleted file holds no conflict marker', async (t) => {
  const conflict: Conflict = {
    start: (other) => writeFile(join(other, 'gone.txt'), 'start\n'),
    branch: async (worktree) => {
      await writeFile(join(worktree, 'a.txt'), 'branch\n');
      await writeFile(join(worktree, 'gone.txt'), 'branch\n');
    },
    base: async (other) => {
      await writeFile(join(other, 'a.txt'), 'base\n');
      await rm(join(other, 'gone.txt'));
    },
  };
  const { target, report } = await answerHandOver(t, conflict, 'Keep both.', async (worktree) => {
    await writeFile(join(worktree, 'a.txt'), 'branch and base\n');
    await writeFile(join(worktree, 'gone.txt'), 'branch\n');
  });
  expect(report.outcome, report.reason).toBe('done');
  const prompt = target.prompts.find((entry) => entry.role === 'fixer')!.prompt;
  expect(prompt).toMatch(/a\.txt\ngone\.txt/);
  expect(prompt).toMatch(/no conflict marker(?:(?!a\.txt)[^]){0,200}gone\.txt/);
});

test('a user who takes the hand-over label off without an answer gets the issue handed over again with no fixer run and nothing pushed', async (t) => {
  const [, conflict] = MARKERLESS[0]!;
  const { target, base, before, report } = await answerHandOver(
    t,
    conflict,
    undefined,
    async () => undefined,
  );
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('merge conflict');
  expect(roles(target)).toStrictEqual([]);
  expect(target.comments.at(-1)).toMatch(/no conflict marker/);
  expect(await remoteMain(base)).toBe(before);
});

test('a user whose change conflicts with the base in a text file with a non-ASCII name gets the file to the fixer by its real name and the change landed', async (t) => {
  const file = 'docs/café 日本.txt';
  const { target, base } = await realMerge(
    t,
    async (worktree) => {
      await writeFile(join(worktree, file), 'branch and base\n');
      await git(worktree, 'add', '--', file);
    },
    {
      start: async (other) => {
        await mkdir(join(other, 'docs'));
        await writeFile(join(other, file), 'start\n');
      },
      branch: (worktree) => writeFile(join(worktree, file), 'branch\n'),
      base: (other) => writeFile(join(other, file), 'base\n'),
    },
  );
  const report = await target.run();
  expect(report.reason).toBe(undefined);
  expect(report.outcome).toBe('done');
  const fix = target.events.find((record) => record.kind === 'fix.start');
  expect(fix?.cause).toBe('conflict');
  const conflicts = target.events.find((record) => record.kind === 'rebase.conflicts');
  expect(conflicts?.files).toStrictEqual([file]);
  const fixer = target.prompts.find((entry) => entry.role === 'fixer')!.prompt;
  expect(fixer.includes(file)).toBeTruthy();
  expect(await git(base, 'show', `${await remoteMain(base)}:${file}`)).toBe('branch and base');
});

test('a user whose base deletes a file with a non-ASCII name that the branch changes gets the issue handed over with the file named by its real name', async (t) => {
  const file = 'café.txt';
  const { target } = await realMerge(t, (worktree) => git(worktree, 'commit', '-qam', 'merge'), {
    start: (other) => writeFile(join(other, file), 'start\n'),
    branch: (worktree) => writeFile(join(worktree, file), 'branch\n'),
    base: (other) => rm(join(other, file)),
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('merge conflict');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer']);
  const comment = target.comments.at(-1)!;
  expect(comment).toMatch(/no conflict marker.*café\.txt/s);
  expect(comment).not.toMatch(/\\303/);
});

test('a user whose fixer checks out another branch and then fails gets a hand-over with both branches and its checkout intact', async (t) => {
  let strayHead = '';
  let worktree = '';
  let otherHead = '';
  const { target } = await realMerge(t, async (cwd) => {
    worktree = cwd;
    await git(cwd, 'merge', '--abort');
    await writeFile(join(cwd, 'stray.txt'), 'stray\n');
    await git(cwd, 'add', 'stray.txt');
    await git(cwd, 'commit', '-q', '-m', 'stray');
    strayHead = await git(cwd, 'rev-parse', 'HEAD');
    await git(cwd, 'checkout', '-q', '-b', 'other', 'origin/main');
    await writeFile(join(cwd, 'other.txt'), 'other\n');
    await git(cwd, 'add', 'other.txt');
    await git(cwd, 'commit', '-q', '-m', 'other');
    otherHead = await git(cwd, 'rev-parse', 'HEAD');
    throw new Error('the fixer timed out');
  });
  const report = await target.run();
  expect(report.reason).toBe('agent changed HEAD');
  expect(target.comments.at(-1)).toContain('the fixer timed out');
  expect(await git(target.context.repo.root, 'rev-parse', 'other')).toBe(otherHead);
  expect(await git(target.context.repo.root, 'rev-parse', ISSUE_BRANCH)).toBe(strayHead);
  expect(await currentBranch(worktree)).toBe('other');
  expect(target.pushed.length).toBe(1);
});

test('a user whose conflict fixer fails briefly gets it run again on the same unresolved merge and the change landed', async (t) => {
  const tries: string[] = [];
  const { target, base } = await realMerge(t, async (worktree) => {
    tries.push(
      [
        await git(worktree, 'rev-parse', 'MERGE_HEAD'),
        await git(worktree, 'status', '--porcelain', '--untracked-files=all'),
        await readFile(join(worktree, 'a.txt'), 'utf8'),
      ].join('\n'),
    );
    await writeFile(join(worktree, 'a.txt'), 'branch and base\n');
    if (tries.length === 1) {
      await writeFile(join(worktree, 'left-over.txt'), 'left over\n');
      await git(worktree, 'add', '-A');
      throw new Error('The fixer agent failed: fetch failed: Connect Timeout Error');
    }
  });
  const report = await target.run();
  expect(report.reason).toBe(undefined);
  expect(report.outcome).toBe('done');
  expect(report.ciFixes).toBe(1);
  expect(tries.length).toBe(2);
  expect(tries[1]).toBe(tries[0]);
  expect(await git(base, 'show', `${await remoteMain(base)}:a.txt`)).toBe('branch and base');
  expect(await git(base, 'ls-tree', '--name-only', await remoteMain(base))).not.toContain(
    'left-over.txt',
  );
});

test('a user whose conflict fixer moves code into a new file gets the new file landed on the base branch', async (t) => {
  const { target, base } = await realMerge(t, async (worktree) => {
    await writeFile(join(worktree, 'a.txt'), 'see shared.txt\n');
    await writeFile(join(worktree, 'shared.txt'), 'branch and base\n');
  });
  const report = await target.run();
  expect(report.reason).toBe(undefined);
  expect(report.outcome).toBe('done');
  const landed = await remoteMain(base);
  expect(await git(base, 'show', `${landed}:a.txt`)).toBe('see shared.txt');
  expect(await git(base, 'show', `${landed}:shared.txt`)).toBe('branch and base');
});
