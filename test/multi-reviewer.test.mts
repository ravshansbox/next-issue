import { setImmediate } from 'node:timers/promises';
import { expect, type TestContext, test, vi } from 'vitest';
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
import { REAL_CLOCK } from '../src/worker/poll.mts';
import type { Verdict } from '../src/worker/verdict.mts';

const ALPHA = 'acme/alpha-model';
const BRAVO = 'acme/bravo-model';

type Reply = Verdict | Error | 'no verdict';

type Review = { model: string; prompt: string };

async function panel(
  t: TestContext,
  alpha: Reply[],
  bravo: Reply[],
  plan: Plan = {},
): Promise<{ target: Harness; reviews: Review[] }> {
  const target = await harness(t, {
    ...plan,
    config: {
      ...plan.config,
      models: { reviewer: [ALPHA, BRAVO] as unknown as string },
    },
  });
  const reviews: Review[] = [];
  const replies: Record<string, Reply[]> = { [ALPHA]: [...alpha], [BRAVO]: [...bravo] };
  const fake = target.context.ports.runAgent;
  target.context.ports.runAgent = async (recorder, request) => {
    if (request.name !== 'reviewer') {
      return fake(recorder, request);
    }
    const model = String(request.model);
    reviews.push({ model, prompt: request.prompt });
    const reply = replies[model]?.shift() ?? APPROVE;
    if (reply instanceof Error) {
      throw reply;
    }
    return result(
      reply === 'no verdict' ? 'reviewed' : `\`\`\`json\n${JSON.stringify(reply)}\n\`\`\``,
    );
  };
  return { target, reviews };
}

const HANGS = { timeout: 30_000 };

function startInPairs(target: Harness): void {
  let waiting: (() => void) | undefined;
  const scripted = target.context.ports.runAgent;
  target.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'reviewer') {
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
  'a user who sets two reviewer models sees both first reviews run at once, each independent and numbered, and the change landed without a cross-review when neither finds anything',
  HANGS,
  async (t) => {
    const { target, reviews } = await panel(t, [APPROVE], [APPROVE]);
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
  },
);

test(
  'a user whose two reviewers find problems sees each get every first verdict by reviewer number in a second cycle run at once, and the change landed once both withdraw',
  HANGS,
  async (t) => {
    const { target, reviews } = await panel(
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
  },
);

test('a user whose reviewers still disagree after the cross-review sees one fixer get only the final open findings by reviewer number, and the next round start again at cycle 1 on the updated diff', async (t) => {
  const { target, reviews } = await panel(
    t,
    [changes('Withdrawn finding.'), APPROVE, APPROVE],
    [changes('First wording.'), changes('Kept finding.'), APPROVE],
    { config: { maxReviewRounds: 2 } },
  );
  target.context.ports.diff = async () => `diff at head ${target.head()}`;

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(roles(target).filter((role) => role === 'fixer')).toHaveLength(1);
  const fixer = promptFor(target, 'fixer');
  expect(fixer).toMatch(attributed(2, 'Kept finding\\.'));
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

test('a user whose two reviewers each keep a finding sees both findings reach the fixer with their reviewer numbers', async (t) => {
  const { target } = await panel(
    t,
    [changes('Alpha finding.'), changes('Alpha finding.'), APPROVE],
    [changes('Bravo finding.'), changes('Bravo finding.'), APPROVE],
  );

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  const fixer = promptFor(target, 'fixer');
  expect(fixer).toMatch(attributed(1, 'Alpha finding\\.'));
  expect(fixer).toMatch(attributed(2, 'Bravo finding\\.'));
});

test('a user in the last review round whose reviewers keep only minor findings sees the change landed after the cross-review', async (t) => {
  const { target, reviews } = await panel(
    t,
    [minor('Alpha taste.'), minor('Alpha taste.')],
    [APPROVE, minor('Bravo taste.')],
    { config: { maxReviewRounds: 1 } },
  );

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(reviews).toHaveLength(4);
  expect(roles(target)).not.toContain('fixer');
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
