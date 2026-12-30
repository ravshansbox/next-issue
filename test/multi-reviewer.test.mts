import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { expect, type TestContext, test, vi } from 'vitest';
import { clones, git } from './clones.mts';
import {
  APPROVE,
  changes,
  type Harness,
  harness,
  ISSUE,
  minor,
  type Plan,
  result,
  roles,
  commentThread,
} from './harness.mts';
import { useGit, writeFiles } from './real-git.mts';
import { AccountError } from '../src/worker/agents.mts';
import { REAL_CLOCK } from '../src/worker/poll.mts';
import type { Verdict } from '../src/worker/verdict.mts';

const ALPHA = 'acme/alpha-model';
const BRAVO = 'acme/bravo-model';
const CHARLIE = 'acme/charlie-model';

type Reply = Verdict | Error | 'no verdict';

type Review = { model: string; prompt: string };

async function panel(
  t: TestContext,
  alpha: Reply[],
  bravo: Reply[],
  plan: Plan = {},
  charlie: Reply[] = [],
  list: string[] = [ALPHA, BRAVO],
): Promise<{ target: Harness; reviews: Review[] }> {
  const target = await harness(t, {
    ...plan,
    config: {
      ...plan.config,
      models: { reviewer: list as unknown as string },
    },
  });
  const reviews: Review[] = [];
  const replies: Record<string, Reply[]> = {
    [ALPHA]: [...alpha],
    [BRAVO]: [...bravo],
    [CHARLIE]: [...charlie],
  };
  const fake = target.context.ports.runAgent;
  target.context.ports.runAgent = async (recorder, request) => {
    if (request.model === undefined) {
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

const THREE = [ALPHA, BRAVO, CHARLIE];

const HANGS = { timeout: 30_000 };

function startTogether(target: Harness, count: number): void {
  const waiting: Array<() => void> = [];
  const scripted = target.context.ports.runAgent;
  target.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'reviewer') {
      await new Promise<void>((resolve) => {
        waiting.push(resolve);
        if (waiting.length === count) {
          for (const release of waiting.splice(0)) {
            release();
          }
        }
      });
    }
    return scripted(recorder, request);
  };
}

function promptsOf(reviews: Review[], model: string): string[] {
  return reviews.filter((review) => review.model === model).map((review) => review.prompt);
}

function attributed(number: number, detail: string): RegExp {
  return new RegExp(
    `reviewer ${number}\\b(?:(?!reviewer (?!${number}\\b)\\d)[\\s\\S])*${detail}`,
    'i',
  );
}

function promptFor(target: Harness, role: string): string {
  return target.prompts.find((entry) => entry.role === role)!.prompt;
}

test(
  'a user who sets three reviewer models sees all three review the diff once at the same time, with no cross-review or judge, and the change landed when none finds anything',
  HANGS,
  async (t) => {
    const { target, reviews } = await panel(t, [], [], {}, [], THREE);
    startTogether(target, 3);
    target.context.ports.diff = async () => 'unified-diff-of-the-change';

    const report = await target.run();

    expect(report.outcome, report.reason).toBe('done');
    expect(modelsOf(reviews)).toStrictEqual([ALPHA, BRAVO, CHARLIE]);
    for (const { prompt } of reviews) {
      expect(prompt).toContain('unified-diff-of-the-change');
      expect(prompt).not.toMatch(/cross-review|## Judgement|cycle \d of 2/i);
    }
  },
);

test(
  'a user whose three reviewers disagree sees each review once per round and the fixer get the findings of all together by reviewer number without model names',
  HANGS,
  async (t) => {
    const { target, reviews } = await panel(
      t,
      [changes('Alpha finding.')],
      [APPROVE],
      { config: { maxPreApprovalReviewRounds: 2, maxPostApprovalReviewRounds: 2 } },
      [minor('Charlie finding.')],
      THREE,
    );
    startTogether(target, 3);

    const report = await target.run();

    expect(report.outcome, report.reason).toBe('done');
    expect(modelsOf(reviews)).toStrictEqual([ALPHA, ALPHA, BRAVO, BRAVO, CHARLIE, CHARLIE]);
    expect(roles(target).filter((role) => role === 'fixer')).toHaveLength(1);
    const fixer = promptFor(target, 'fixer');
    expect(fixer).toMatch(attributed(1, 'Alpha finding\\.'));
    expect(fixer).toMatch(attributed(3, 'Charlie finding\\.'));
    for (const model of THREE) {
      expect(fixer).not.toContain(model);
    }
  },
);

test('a user with two reviewers sees the next review round name the reviewer number of each earlier finding, without model names', async (t) => {
  const { target, reviews } = await panel(
    t,
    [changes('Alpha finding.'), APPROVE],
    [changes('Bravo finding.'), APPROVE],
  );

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  const later = [...promptsOf(reviews, ALPHA).slice(1), ...promptsOf(reviews, BRAVO).slice(1)];
  expect(later).toHaveLength(2);
  for (const prompt of later) {
    expect(prompt).toMatch(attributed(1, 'Alpha finding\\.'));
    expect(prompt).toMatch(attributed(2, 'Bravo finding\\.'));
    expect(prompt).not.toContain(ALPHA);
    expect(prompt).not.toContain(BRAVO);
  }
});

test('a user in the last review round whose two reviewers raise only minor findings sees the change landed', async (t) => {
  const { target } = await panel(t, [minor('Alpha taste.')], [minor('Bravo taste.')], {
    config: { maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 1 },
  });

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(roles(target)).not.toContain('fixer');
});

test('a user in the last review round whose second reviewer alone raises a blocking finding sees nothing landed', async (t) => {
  const { target } = await panel(t, [APPROVE], [changes('Bravo finding.')], {
    config: { maxPreApprovalReviewRounds: 1, maxPostApprovalReviewRounds: 1 },
  });

  await target.run();

  expect(target.labels.at(-1)?.label).toBe('status:needs-human');
  expect(target.landed).toStrictEqual([]);
});

test('a user whose last reviewer changes HEAD gets the issue handed over with nothing landed', async (t) => {
  const { target } = await panel(t, [], []);
  const scripted = target.context.ports.runAgent;
  target.context.ports.runAgent = async (recorder, request) => {
    if (request.model === BRAVO) {
      await target.context.ports.commitAll(request.cwd, 'reviewer commit');
    }
    return scripted(recorder, request);
  };

  const report = await target.run();

  expect(report.reason).toBe('agent changed HEAD');
  expect(target.landed).toStrictEqual([]);
});

test('a user whose last reviewer edits the worktree sees the fixer start without the edits', async (t) => {
  const { repo } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const { target } = await panel(t, [changes('Alpha finding.'), APPROVE], [], { root: repo.root });
  const seen: Array<{ implemented: string; added: boolean }> = [];
  useGit(target, async (worktree) => {
    seen.push({
      implemented: await readFile(join(worktree, 'implementer.txt'), 'utf8'),
      added: existsSync(join(worktree, 'reviewer.txt')),
    });
    await writeFiles(worktree, { 'fixer.txt': 'fixer\n' });
  });
  const scripted = target.context.ports.runAgent;
  target.context.ports.runAgent = async (recorder, request) => {
    if (request.model === BRAVO) {
      await writeFiles(request.cwd, {
        'implementer.txt': 'reviewer\n',
        'reviewer.txt': 'reviewer\n',
      });
    }
    return scripted(recorder, request);
  };

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(seen).toStrictEqual([{ implemented: 'implementer\n', added: false }]);
});

const FAILURES: Array<[string, Reply, string]> = [
  ['gives no verdict', 'no verdict', 'needs-human'],
  ['fails', new Error('the reviewer timed out'), 'error'],
];

for (const [failure, reply, outcome] of FAILURES) {
  test(`a user with two reviewers of whom the last ${failure} gets the issue handed over with nothing fixed or landed`, async (t) => {
    const { target, reviews } = await panel(t, [changes('Alpha finding.')], [reply]);

    const report = await target.run();

    expect(report.outcome).toBe(outcome);
    expect(target.labels.at(-1)?.label).toBe('status:needs-human');
    expect(reviews).toHaveLength(2);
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

const ALREADY_DONE: Plan = {
  commits: [false],
  implementerText: ['done: src/flag.mts already reads the flag.'],
};

test('a user with two reviewers whose implementer finds the issue already done gets it closed only after both check the claim', async (t) => {
  const { target, reviews } = await panel(t, [APPROVE], [APPROVE], ALREADY_DONE);

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(target.closed).toStrictEqual([7]);
  expect(modelsOf(reviews)).toStrictEqual([ALPHA, BRAVO]);
  for (const { prompt } of reviews) {
    expect(prompt).toContain('src/flag.mts already reads the flag.');
  }
  expect(reviews[1]!.prompt).toBe(reviews[0]!.prompt);
});

const DISPUTES: Array<[string, Reply[], Reply[], string]> = [
  ['first', [changes('The flag is never read.')], [APPROVE], 'The flag is never read.'],
  ['second', [APPROVE], [changes('The flag is never read.')], 'The flag is never read.'],
];

for (const [position, alpha, bravo, finding] of DISPUTES) {
  test(`a user whose ${position} reviewer disputes an already-done claim gets a hand-over with the finding instead of a closed issue`, async (t) => {
    const { target, reviews } = await panel(t, alpha, bravo, ALREADY_DONE);

    const report = await target.run();

    expect(report.outcome, report.reason).toBe('needs-human');
    expect(target.closed).toStrictEqual([]);
    expect(modelsOf(reviews)).toStrictEqual([ALPHA, BRAVO]);
    expect(target.issueNotes.at(-1)?.body).toContain(finding);
  });
}

test('a user whose second reviewer gives no verdict on an already-done claim gets a hand-over instead of a closed issue', async (t) => {
  const { target, reviews } = await panel(t, [APPROVE], ['no verdict'], ALREADY_DONE);

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('needs-human');
  expect(target.closed).toStrictEqual([]);
  expect(modelsOf(reviews)).toStrictEqual([ALPHA, BRAVO]);
});

const RETRIED_CLAIMS: Array<[string, string, string[]]> = [
  ['the same', 'src/flag.mts already reads the flag.', [BRAVO]],
  ['changed', 'src/options.mts already reads the flag.', [ALPHA, BRAVO]],
];

for (const [evidence, retried, models] of RETRIED_CLAIMS) {
  test(`a user who retries an already-done check with ${evidence} evidence after a usage limit sees ${models.length === 1 ? 'only the limited reviewer' : 'every reviewer'} run again`, async (t) => {
    const { target, reviews } = await panel(t, [APPROVE], [usageLimit(), APPROVE], {
      commits: [false, false],
      implementerText: ['done: src/flag.mts already reads the flag.', `done: ${retried}`],
    });
    await limitedOnce(target);
    reviews.length = 0;

    const report = await target.run();

    expect(report.outcome, report.reason).toBe('done');
    expect(modelsOf(reviews)).toStrictEqual(models);
  });
}

test('a user who sets a list of one reviewer model sees one reviewer run with that model', async (t) => {
  const { target, reviews } = await panel(t, [changes('Alpha finding.'), APPROVE], []);
  target.context.config.models.reviewer = [ALPHA] as unknown as string;

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(reviews.map((review) => review.model)).toStrictEqual([ALPHA, ALPHA]);
  expect(promptFor(target, 'fixer')).toContain('Alpha finding.');
  expect(promptFor(target, 'fixer')).not.toMatch(/reviewer 1/i);
  expect(reviews[1]!.prompt).not.toMatch(/reviewer 1/i);
});

function usageLimit(): AccountError {
  return new AccountError('reviewer', 'rate_limit', 'The usage limit has been reached');
}

function modelsOf(reviews: Review[]): string[] {
  return reviews.map((review) => review.model).sort();
}

async function limitedOnce(target: Harness): Promise<void> {
  await expect(target.run()).rejects.toThrow('rate_limit');
  expect(target.landed).toStrictEqual([]);
  expect(roles(target)).not.toContain('fixer');
}

function restarted(first: Harness, plan: Plan = {}): Plan {
  return { root: first.context.repo.root, head: Number(first.head()), ...plan };
}

test('a user whose second reviewer hits a usage limit sees the next try call only that reviewer and land the change with the kept review of the first', async (t) => {
  const { target, reviews } = await panel(t, [APPROVE], [usageLimit(), APPROVE]);
  await limitedOnce(target);
  reviews.length = 0;

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(modelsOf(reviews)).toStrictEqual([BRAVO]);
});

test('a user whose second reviewer stays limited sees each further try call only that reviewer and nothing approved or landed', async (t) => {
  const { target, reviews } = await panel(t, [APPROVE], [usageLimit(), usageLimit()]);
  await limitedOnce(target);
  reviews.length = 0;

  await limitedOnce(target);

  expect(modelsOf(reviews)).toStrictEqual([BRAVO]);
  expect((await target.state())!.approvedHead).toBe(undefined);
});

test('a user whose last reviewer hits a usage limit sees the fixer get the kept findings of the first and the new findings of the last', async (t) => {
  const { target, reviews } = await panel(
    t,
    [changes('Alpha finding.'), APPROVE],
    [usageLimit(), changes('Bravo finding.'), APPROVE],
  );
  await limitedOnce(target);
  reviews.length = 0;

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(modelsOf(reviews)).toStrictEqual([ALPHA, BRAVO, BRAVO]);
  const fixer = promptFor(target, 'fixer');
  expect(fixer).toMatch(attributed(1, 'Alpha finding\\.'));
  expect(fixer).toMatch(attributed(2, 'Bravo finding\\.'));
});

test('a user who restarts the worker after a usage limit sees only the limited reviewer run again and the change landed', async (t) => {
  const first = await panel(t, [APPROVE], [usageLimit()]);
  await limitedOnce(first.target);
  const { target, reviews } = await panel(t, [APPROVE], [APPROVE], restarted(first.target));

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(modelsOf(reviews)).toStrictEqual([BRAVO]);
});

async function switchedFromPiToCodex(
  t: TestContext,
  list: [string, string],
): Promise<{ target: Harness; reviews: string[] }> {
  const [high, medium] = list;
  const models = { reviewer: list as unknown as string };
  const approval = result(`\`\`\`json\n${JSON.stringify(APPROVE)}\n\`\`\``);
  const first = await harness(t, { config: { cli: 'pi', models } });
  const scripted = first.context.ports.runAgent;
  first.context.ports.runAgent = async (recorder, request) => {
    if (request.name !== 'reviewer') {
      return scripted(recorder, request);
    }
    expect(request.cli).toBe('pi');
    expect([high, medium]).toContain(request.model);
    if (request.model === medium) {
      throw usageLimit();
    }
    return approval;
  };
  await limitedOnce(first);

  const target = await harness(t, restarted(first, { config: { cli: 'codex', models } }));
  const reviews: string[] = [];
  const resumed = target.context.ports.runAgent;
  target.context.ports.runAgent = async (recorder, request) => {
    if (request.name !== 'reviewer') {
      return resumed(recorder, request);
    }
    reviews.push(`${request.cli}:${request.model}`);
    return approval;
  };
  return { target, reviews };
}

test('a user who switches from Pi to Codex after a reviewer hits a usage limit gets both configured reviews on Codex before landing', async (t) => {
  const { target, reviews } = await switchedFromPiToCodex(t, ['gpt-5:high', 'gpt-5:medium']);

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(target.landed).toHaveLength(1);
  expect(reviews.sort()).toStrictEqual(['codex:gpt-5:high', 'codex:gpt-5:medium']);
});

test('a user who switches from Pi to Codex with every reviewer pinned to Pi sees only the limited reviewer run again and the change landed', async (t) => {
  const { target, reviews } = await switchedFromPiToCodex(t, ['pi:gpt-5:high', 'pi:gpt-5:medium']);

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(target.landed).toHaveLength(1);
  expect(reviews).toStrictEqual([expect.stringContaining('pi:gpt-5:medium')]);
});

const CHANGED_INPUTS: Array<[string, Plan, string[]?]> = [
  ['the issue title', { issue: { ...ISSUE, title: 'Add two flags' } }],
  ['the issue body', { issue: { ...ISSUE, body: 'Please add them.' } }],
  ['the comments', { thread: [{ author: 'maintainer', body: 'Name it --loud.' }] }],
  ['the models.reviewer setting', {}, [ALPHA, CHARLIE]],
];

for (const [input, plan, list] of CHANGED_INPUTS) {
  test(`a user who changes ${input} after a usage limit sees every reviewer run again`, async (t) => {
    const first = await panel(t, [APPROVE], [usageLimit()]);
    await limitedOnce(first.target);
    const { target, reviews } = await panel(
      t,
      [APPROVE],
      [APPROVE],
      restarted(first.target, plan),
      [],
      list,
    );

    const report = await target.run();

    expect(report.outcome, report.reason).toBe('done');
    expect(modelsOf(reviews)).toStrictEqual([...(list ?? [ALPHA, BRAVO])].sort());
  });
}

test('a user whose issue branch gets a new head commit after a usage limit sees every reviewer run again', async (t) => {
  const first = await panel(t, [APPROVE], [usageLimit()]);
  await limitedOnce(first.target);
  const { target, reviews } = await panel(
    t,
    [APPROVE],
    [APPROVE],
    restarted(first.target, { head: Number(first.target.head()) + 1 }),
  );

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(modelsOf(reviews)).toStrictEqual([ALPHA, BRAVO]);
});

test('a user whose fixer disputes the findings after a resumed review sees every reviewer run again in the next round', async (t) => {
  const { target, reviews } = await panel(
    t,
    [changes('Alpha finding.'), APPROVE],
    [usageLimit(), APPROVE, APPROVE],
    { fixerText: ['unrelated: the flag follows the convention'] },
  );
  await limitedOnce(target);
  reviews.length = 0;

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(modelsOf(reviews)).toStrictEqual([ALPHA, BRAVO, BRAVO]);
});

test('a user whose implementer publishes a plan before a usage limit sees the next try call only the limited reviewer', async (t) => {
  const { target, reviews } = await panel(t, [APPROVE], [usageLimit(), APPROVE]);
  const thread = commentThread(target);
  const scripted = target.context.ports.runAgent;
  target.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      const path = /[^\s`'"]*\/\.next-issue\/plan-7\.md/.exec(request.prompt)![0];
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, '- [x] Add the flag\n');
    }
    return scripted(recorder, request);
  };
  await limitedOnce(target);
  expect(
    thread.comments.filter((comment) => comment.body.includes('- [x] Add the flag')),
  ).toHaveLength(1);
  reviews.length = 0;

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(modelsOf(reviews)).toStrictEqual([BRAVO]);
});

test('a user whose first reviewer changes HEAD while the second hits a usage limit sees the next try run both reviewers again', async (t) => {
  const { target, reviews } = await panel(t, [APPROVE, APPROVE], [usageLimit(), APPROVE]);
  const scripted = target.context.ports.runAgent;
  let committed = false;
  target.context.ports.runAgent = async (recorder, request) => {
    if (request.model === ALPHA && !committed) {
      committed = true;
      await target.context.ports.commitAll(request.cwd, 'reviewer commit');
    }
    return scripted(recorder, request);
  };
  await limitedOnce(target);
  reviews.length = 0;

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(modelsOf(reviews)).toStrictEqual([ALPHA, BRAVO]);
});

test('a user whose review used a kept verdict sees the review comment name the model and thinking level of both reviewers', async (t) => {
  const { target } = await panel(t, [APPROVE], [usageLimit(), APPROVE]);
  const scripted = target.context.ports.runAgent;
  target.context.ports.runAgent = async (recorder, request) => {
    const reply = await scripted(recorder, request);
    return request.name === 'reviewer'
      ? { ...reply, model: String(request.model), thinking: 'high' }
      : reply;
  };
  await limitedOnce(target);

  await target.run();

  const comment = target.comments.find((body) => body.includes('Reviewer 1'))!;
  expect(comment).toContain('Reviewer 1 · `acme/alpha-model` · `high`');
  expect(comment).toContain('Reviewer 2 · `acme/bravo-model` · `high`');
});
