import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { expect, type TestContext, test, vi } from 'vitest';
import { clones, git } from './clones.mts';
import {
  APPROVE,
  changes,
  type Harness,
  harness,
  minor,
  type Plan,
  result,
  roles,
} from './harness.mts';
import { useGit, writeFiles } from './real-git.mts';
import { REAL_CLOCK } from '../src/worker/poll.mts';
import type { Verdict } from '../src/worker/verdict.mts';

const ALPHA = 'acme/alpha-model';
const BRAVO = 'acme/bravo-model';
const JUDGE = 'acme/judge-model';

type Reply = Verdict | Error | 'no verdict';

type Review = { model: string; prompt: string };

async function panel(
  t: TestContext,
  alpha: Reply[],
  bravo: Reply[],
  plan: Plan = {},
  judge: Reply[] = [],
  list: string[] = [ALPHA, BRAVO, JUDGE],
): Promise<{ target: Harness; reviews: Review[]; judged: string[] }> {
  const target = await harness(t, {
    ...plan,
    config: {
      ...plan.config,
      models: { reviewer: list as unknown as string },
    },
  });
  const reviews: Review[] = [];
  const judged: string[] = [];
  const replies: Record<string, Reply[]> = {
    [ALPHA]: [...alpha],
    [BRAVO]: [...bravo],
    [JUDGE]: [...judge],
  };
  const fake = target.context.ports.runAgent;
  target.context.ports.runAgent = async (recorder, request) => {
    if (request.model === undefined) {
      return fake(recorder, request);
    }
    const model = String(request.model);
    if (model === JUDGE) {
      judged.push(request.prompt);
    } else {
      reviews.push({ model, prompt: request.prompt });
    }
    const reply = replies[model]?.shift() ?? APPROVE;
    if (reply instanceof Error) {
      throw reply;
    }
    return result(
      reply === 'no verdict' ? 'reviewed' : `\`\`\`json\n${JSON.stringify(reply)}\n\`\`\``,
    );
  };
  return { target, reviews, judged };
}

const HANGS = { timeout: 30_000 };

function startInPairs(target: Harness): void {
  let waiting: (() => void) | undefined;
  const scripted = target.context.ports.runAgent;
  target.context.ports.runAgent = async (recorder, request) => {
    if (request.model === ALPHA || request.model === BRAVO) {
      if (waiting === undefined) {
        await new Promise<void>((resolve) => {
          waiting = resolve;
        });
      } else {
        waiting();
        waiting = undefined;
      }
    }
    return scripted(recorder, request);
  };
}

function promptsOf(reviews: Review[], model: string): string[] {
  return reviews.filter((review) => review.model === model).map((review) => review.prompt);
}

function attributed(number: number, detail: string): RegExp {
  const other = number === 1 ? 2 : 1;
  return new RegExp(`reviewer ${number}\\b(?:(?!reviewer ${other}\\b)[\\s\\S])*${detail}`, 'i');
}

function promptFor(target: Harness, role: string): string {
  return target.prompts.find((entry) => entry.role === role)!.prompt;
}

test(
  'a user who sets three reviewer models sees the first two review at once, each independent and numbered, and the change landed without a cross-review or a judge when neither finds anything',
  HANGS,
  async (t) => {
    const { target, reviews, judged } = await panel(t, [APPROVE], [APPROVE]);
    startInPairs(target);

    const report = await target.run();

    expect(report.outcome, report.reason).toBe('done');
    expect(reviews.map((review) => review.model).sort()).toStrictEqual([ALPHA, BRAVO]);
    const [first] = promptsOf(reviews, ALPHA);
    const [second] = promptsOf(reviews, BRAVO);
    expect(first).toMatch(/reviewer 1 of 2/i);
    expect(second).toMatch(/reviewer 2 of 2/i);
    for (const prompt of [first!, second!]) {
      expect(prompt).toMatch(/cycle 1 of 2/i);
      expect(prompt).toMatch(/cross-review/i);
      expect(prompt).toMatch(/independent/i);
      expect(prompt).toContain('the diff');
    }
    expect(first).not.toContain(BRAVO);
    expect(second).not.toContain(ALPHA);
    expect(judged).toStrictEqual([]);
  },
);

test(
  'a user whose two reviewers find problems sees each get every first verdict by reviewer number in a second cycle run at once, and the change landed with no judge once both withdraw',
  HANGS,
  async (t) => {
    const { target, reviews, judged } = await panel(
      t,
      [{ ...changes('Alpha finding.'), summary: 'Alpha summary.' }, APPROVE],
      [{ ...changes('Bravo finding.'), summary: 'Bravo summary.' }, APPROVE],
    );
    startInPairs(target);

    const report = await target.run();

    expect(report.outcome, report.reason).toBe('done');
    expect(reviews).toHaveLength(4);
    for (const [model, number] of [
      [ALPHA, 1],
      [BRAVO, 2],
    ] as const) {
      const prompt = promptsOf(reviews, model)[1]!;
      expect(prompt).toMatch(new RegExp(`reviewer ${number} of 2`, 'i'));
      expect(prompt).toMatch(/cycle 2 of 2/i);
      expect(prompt).toMatch(/final/i);
      expect(prompt).toMatch(/withdraw/i);
      expect(prompt).toMatch(/consensus/i);
      expect(prompt).toMatch(attributed(1, 'Alpha finding\\.'));
      expect(prompt).toMatch(attributed(2, 'Bravo finding\\.'));
      expect(prompt).toContain('Alpha summary.');
      expect(prompt).toContain('Bravo summary.');
      expect(prompt).not.toContain(ALPHA);
      expect(prompt).not.toContain(BRAVO);
    }
    expect(roles(target)).not.toContain('fixer');
    expect(judged).toStrictEqual([]);
  },
);

test('a user whose reviewers still disagree after the cross-review sees the fixer get only the findings that the judge upholds, and the next round start again at cycle 1 on the updated diff', async (t) => {
  const { target, reviews, judged } = await panel(
    t,
    [changes('Withdrawn finding.'), APPROVE, APPROVE],
    [changes('First wording.'), changes('Kept finding.'), APPROVE],
    { config: { maxReviewRounds: 2 } },
    [changes('Upheld finding.')],
  );
  target.context.ports.diff = async () => `diff at head ${target.head()}`;

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(roles(target).filter((role) => role === 'fixer')).toHaveLength(1);
  const fixer = promptFor(target, 'fixer');
  expect(fixer).toContain('Upheld finding.');
  expect(fixer).not.toContain('Kept finding.');
  expect(judged).toHaveLength(1);
  expect(fixer).not.toContain('Withdrawn finding.');
  expect(fixer).not.toContain('First wording.');
  expect(reviews).toHaveLength(6);
  const [before, crossed, after] = promptsOf(reviews, ALPHA);
  expect(crossed).toMatch(/cycle 2 of 2/i);
  expect(after).toMatch(/cycle 1 of 2/i);
  const diffOf = (prompt: string): string => /diff at head \d+/.exec(prompt)![0];
  expect(diffOf(crossed!)).toBe(diffOf(before!));
  expect(diffOf(after!)).not.toBe(diffOf(before!));
});

test('a user whose two reviewers each keep a finding sees the judge get the diff, findings and arguments by reviewer number without model names, and the fixer get only the merged finding of the judge', async (t) => {
  const alpha = { ...changes('Alpha finding.'), summary: 'Alpha argument.' };
  const bravo = { ...changes('Bravo finding.'), summary: 'Bravo argument.' };
  const { target, judged } = await panel(t, [alpha, alpha, APPROVE], [bravo, bravo, APPROVE], {}, [
    changes('Merged finding.'),
  ]);
  target.context.ports.diff = async () => 'unified-diff-of-the-change';

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(judged).toHaveLength(1);
  const [prompt] = judged;
  expect(prompt).toContain('unified-diff-of-the-change');
  expect(prompt).toMatch(attributed(1, 'Alpha finding\\.'));
  expect(prompt).toMatch(attributed(2, 'Bravo finding\\.'));
  expect(prompt).toMatch(attributed(1, 'Alpha argument\\.'));
  expect(prompt).toMatch(attributed(2, 'Bravo argument\\.'));
  expect(prompt).toMatch(/uphold/i);
  expect(prompt).toMatch(/reject/i);
  expect(prompt).toMatch(/merge/i);
  expect(prompt).toMatch(/severity/i);
  expect(prompt).toMatch(/(add|raise) no [^.]*finding|(not|never) (add|raise) [^.]*finding/i);
  for (const model of [ALPHA, BRAVO, JUDGE]) {
    expect(prompt).not.toContain(model);
  }
  const fixer = promptFor(target, 'fixer');
  expect(fixer).toContain('Merged finding.');
  expect(fixer).not.toContain('Alpha finding.');
  expect(fixer).not.toContain('Bravo finding.');
});

test('a user who sets two reviewer models sees the first review once with no cross-review, the second only judge, and the change landed when the judge rejects the finding', async (t) => {
  const { target, reviews, judged } = await panel(
    t,
    [changes('Alpha finding.')],
    [],
    {},
    [APPROVE],
    [ALPHA, JUDGE],
  );

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(reviews.map((review) => review.model)).toStrictEqual([ALPHA]);
  expect(reviews[0]!.prompt).not.toMatch(/cycle \d of 2/i);
  expect(judged).toHaveLength(1);
  expect(judged[0]).toContain('Alpha finding.');
  expect(roles(target)).not.toContain('fixer');
});

test('a user who sets two reviewer models sees the change landed without a judge when the one reviewer finds nothing', async (t) => {
  const { target, reviews, judged } = await panel(t, [APPROVE], [], {}, [], [ALPHA, JUDGE]);

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(reviews.map((review) => review.model)).toStrictEqual([ALPHA]);
  expect(judged).toStrictEqual([]);
});

test('a user with a judge sees the reviewers and the judge spend one review round together in each round', async (t) => {
  const { target, judged } = await panel(
    t,
    [changes('Alpha finding.'), APPROVE],
    [],
    { config: { maxReviewRounds: 2 } },
    [changes('Upheld finding.')],
    [ALPHA, JUDGE],
  );

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(judged).toHaveLength(1);
  expect(roles(target).filter((role) => role === 'fixer')).toHaveLength(1);
});

test('a user in the last review round whose judge rates a blocking finding as minor sees the change landed', async (t) => {
  const { target, judged } = await panel(
    t,
    [changes('Alpha finding.')],
    [],
    { config: { maxReviewRounds: 1 } },
    [minor('Alpha taste.')],
    [ALPHA, JUDGE],
  );

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(judged).toHaveLength(1);
  expect(roles(target)).not.toContain('fixer');
});

test('a user in the last review round whose judge rates a minor finding as blocking sees nothing landed', async (t) => {
  const { target } = await panel(
    t,
    [minor('Alpha taste.')],
    [],
    { config: { maxReviewRounds: 1 } },
    [changes('Alpha finding.')],
    [ALPHA, JUDGE],
  );

  await target.run();

  expect(target.labels.at(-1)?.label).toBe('status:needs-human');
  expect(target.landed).toStrictEqual([]);
});

const JUDGE_FAILURES: Array<[string, Reply, string]> = [
  ['gives no verdict', 'no verdict', 'needs-human'],
  ['times out', new Error('the judge timed out'), 'error'],
];

for (const [failure, reply, outcome] of JUDGE_FAILURES) {
  test(`a user whose judge ${failure} gets the issue handed over with nothing fixed or landed`, async (t) => {
    const { target, judged } = await panel(
      t,
      [changes('Alpha finding.')],
      [],
      {},
      [reply],
      [ALPHA, JUDGE],
    );

    const report = await target.run();

    expect(report.outcome).toBe(outcome);
    expect(target.labels.at(-1)?.label).toBe('status:needs-human');
    expect(judged).toHaveLength(1);
    expect(roles(target)).not.toContain('fixer');
    expect(target.landed).toStrictEqual([]);
  });
}

test('a user whose judge fails briefly sees only the judge run again and the change landed', async (t) => {
  vi.spyOn(REAL_CLOCK, 'sleep').mockResolvedValue(undefined);
  t.onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const { target, reviews, judged } = await panel(
    t,
    [changes('Alpha finding.')],
    [],
    {},
    [new Error('fetch failed'), APPROVE],
    [ALPHA, JUDGE],
  );

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(reviews).toHaveLength(1);
  expect(judged).toHaveLength(2);
});

test('a user whose judge changes HEAD gets the issue handed over with nothing landed', async (t) => {
  const { target } = await panel(t, [changes('Alpha finding.')], [], {}, [], [ALPHA, JUDGE]);
  const scripted = target.context.ports.runAgent;
  target.context.ports.runAgent = async (recorder, request) => {
    if (request.model === JUDGE) {
      await target.context.ports.commitAll(request.cwd, 'judge commit');
    }
    return scripted(recorder, request);
  };

  const report = await target.run();

  expect(report.reason).toBe('agent changed HEAD');
  expect(target.landed).toStrictEqual([]);
});

test('a user whose judge edits the worktree sees the fixer start without the edits', async (t) => {
  const { repo } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const { target } = await panel(
    t,
    [changes('Alpha finding.'), APPROVE],
    [],
    { root: repo.root },
    [changes('Upheld finding.')],
    [ALPHA, JUDGE],
  );
  const seen: Array<{ implemented: string; added: boolean }> = [];
  useGit(target, async (worktree) => {
    seen.push({
      implemented: await readFile(join(worktree, 'implementer.txt'), 'utf8'),
      added: existsSync(join(worktree, 'judge.txt')),
    });
    await writeFiles(worktree, { 'fixer.txt': 'fixer\n' });
  });
  const scripted = target.context.ports.runAgent;
  target.context.ports.runAgent = async (recorder, request) => {
    if (request.model === JUDGE) {
      await writeFiles(request.cwd, { 'implementer.txt': 'judge\n', 'judge.txt': 'judge\n' });
    }
    return scripted(recorder, request);
  };

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(seen).toStrictEqual([{ implemented: 'implementer\n', added: false }]);
});

const FAILURES: Array<[string, Reply[], number, string]> = [
  ['gives no first verdict', ['no verdict'], 2, 'needs-human'],
  ['fails in the first cycle', [new Error('the reviewer timed out')], 2, 'error'],
  ['gives no final verdict', [changes('Alpha finding.'), 'no verdict'], 4, 'needs-human'],
  [
    'fails in the cross-review',
    [changes('Alpha finding.'), new Error('the reviewer broke')],
    4,
    'error',
  ],
];

for (const [failure, alpha, calls, outcome] of FAILURES) {
  test(`a user with two reviewers of whom one ${failure} gets the issue handed over with nothing fixed or landed`, async (t) => {
    const { target, reviews } = await panel(t, alpha, [APPROVE, APPROVE]);

    const report = await target.run();

    expect(report.outcome).toBe(outcome);
    expect(target.labels.at(-1)?.label).toBe('status:needs-human');
    expect(reviews).toHaveLength(calls);
    expect(roles(target)).not.toContain('fixer');
    expect(target.landed).toStrictEqual([]);
  });
}

async function harnessIdle(): Promise<void> {
  do {
    await setImmediate();
  } while (process.getActiveResourcesInfo().some((name) => /^(FSReq|FileHandle)/.test(name)));
}

function afterFirstFails(target: Harness, later: (cwd: string) => Promise<void>): void {
  let fail = (): void => undefined;
  const failed = new Promise<void>((resolve) => {
    fail = resolve;
  });
  const scripted = target.context.ports.runAgent;
  target.context.ports.runAgent = async (recorder, request) => {
    if (request.name !== 'reviewer') {
      return scripted(recorder, request);
    }
    if (request.model === ALPHA) {
      try {
        return await scripted(recorder, request);
      } finally {
        fail();
      }
    }
    await failed;
    await harnessIdle();
    await later(request.cwd);
    return scripted(recorder, request);
  };
}

test(
  'a user whose first reviewer fails while the second still runs sees the review cleaned up only after the second has ended',
  HANGS,
  async (t) => {
    const { target } = await panel(t, [new Error('the reviewer broke')], [APPROVE]);
    let running = false;
    afterFirstFails(target, async () => {
      running = false;
    });
    const held = target.context.ports.runAgent;
    target.context.ports.runAgent = async (recorder, request) => {
      running ||= request.model === BRAVO;
      return held(recorder, request);
    };
    const cleanedWhileRunning: boolean[] = [];
    const discardChanges = target.context.ports.discardChanges;
    target.context.ports.discardChanges = async (...args) => {
      cleanedWhileRunning.push(running);
      return discardChanges(...args);
    };

    const report = await target.run();

    expect(report.outcome).toBe('error');
    expect(target.labels.at(-1)?.label).toBe('status:needs-human');
    expect(cleanedWhileRunning).not.toContain(true);
  },
);

test(
  'a user whose first reviewer fails briefly before the second changes HEAD gets the issue handed over with the change kept and no second try',
  HANGS,
  async (t) => {
    const { target, reviews } = await panel(t, [new Error('fetch failed')], [APPROVE]);
    let moved = '';
    afterFirstFails(target, async (cwd) => {
      await target.context.ports.commitAll(cwd, 'reviewer commit');
      moved = target.head();
    });

    const report = await target.run();

    expect(report.reason).toBe('agent changed HEAD');
    expect(target.head()).toBe(moved);
    expect(reviews).toHaveLength(2);
    expect(target.landed).toStrictEqual([]);
  },
);

test('a user with two reviewers of whom one fails briefly sees only that reviewer run again and the change landed', async (t) => {
  vi.spyOn(REAL_CLOCK, 'sleep').mockResolvedValue(undefined);
  t.onTestFinished(() => {
    vi.restoreAllMocks();
  });
  const { target, reviews } = await panel(t, [new Error('fetch failed'), APPROVE], [APPROVE]);

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(reviews.map((review) => review.model).sort()).toStrictEqual([ALPHA, ALPHA, BRAVO]);
});

test('a user with two reviewers whose implementer finds the issue already done gets it closed, with each review run on a configured model', async (t) => {
  const { target, reviews } = await panel(t, [APPROVE], [APPROVE], {
    commits: [false],
    implementerText: ['done: src/flag.mts already reads the flag.'],
  });

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(target.closed).toStrictEqual([7]);
  expect(reviews.length).toBeGreaterThan(0);
  for (const review of reviews) {
    expect([ALPHA, BRAVO]).toContain(review.model);
  }
});

test('a user who sets a list of one reviewer model sees one reviewer run with that model', async (t) => {
  const { target, reviews } = await panel(t, [changes('Alpha finding.'), APPROVE], []);
  target.context.config.models.reviewer = [ALPHA] as unknown as string;

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(reviews.map((review) => review.model)).toStrictEqual([ALPHA, ALPHA]);
  expect(reviews[0]!.prompt).not.toMatch(/cycle \d of 2/i);
});
