import { chmod, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type TestContext, vi } from 'vitest';
import type { Config } from '../src/shared/config.mts';
import { discardChanges, revision } from '../src/shared/git.mts';
import { AccountError, runAgent } from '../src/worker/agents.mts';
import { hunter, huntWorktree } from '../src/worker/hunt.mts';
import { clones, commit, git } from './clones.mts';
import { type Harness, harness, type Plan, result } from './harness.mts';
import { tempDir } from './temp-dir.mts';

const ALPHA = 'acme/alpha-model';
const BRAVO = 'acme/bravo-model';
const JUDGE = 'acme/judge-model';
const CHARLIE = 'acme/charlie-model';

const NOTHING = 'Nothing found.\ncandidate: none';
const ALPHA_BUG = 'Alpha evidence: alpha.test.mts fails.\ncandidate: alpha crashes';
const BRAVO_BUG = 'Bravo evidence: bravo.test.mts fails.\ncandidate: bravo loses work';
const FILED = 'Filed.\nissue: https://github.com/acme/tool/issues/9';

function approval(...titles: string[]): string {
  const issues = titles.map((title) => ({ title, severity: 'high', body: `Body of ${title}` }));
  return `Judged.\n\`\`\`json\n${JSON.stringify({ issues })}\n\`\`\``;
}

const APPROVED = approval('fix: alpha crashes');
const REJECTED = approval();

const HANGS = { timeout: 30_000 };

type Reply = string | Error;

type Call = { model: string; prompt: string; cwd: string; commit: string };

type Panel = {
  target: Harness;
  other: string;
  calls: Call[];
  replies: Record<string, Reply[]>;
  watched: ReturnType<typeof hunter>;
};

async function panel(
  t: TestContext,
  replies: Record<string, Reply[]>,
  config: Partial<Config> = {},
  plan: Plan = {},
): Promise<Panel> {
  const { repo, other } = await clones();
  const target = await harness(t, {
    ...plan,
    root: repo.root,
    config: {
      models: { hunter: [ALPHA, BRAVO, JUDGE] },
      ...config,
    },
  });
  const calls: Call[] = [];
  Object.assign(target.context.ports, { huntWorktree, discardChanges, revision });
  target.context.ports.runAgent = async (_recorder, request) => {
    const model = String(request.model);
    calls.push({
      model,
      prompt: request.prompt,
      cwd: request.cwd,
      commit: await revision(request.cwd),
    });
    const reply = replies[model]?.shift() ?? (model === JUDGE ? REJECTED : NOTHING);
    if (reply instanceof Error) {
      throw reply;
    }
    return result(reply);
  };
  return { target, other, calls, replies, watched: hunter(target.context) };
}

function quota(resetsAt?: number): AccountError {
  return new AccountError('hunter', 'rate_limit', 'You have hit your limit.', resetsAt);
}

function titles(target: Harness): string[] {
  return target.created.map((issue) => issue.title);
}

function fakeDate(t: TestContext): (minutes: number) => void {
  vi.useFakeTimers({ toFake: ['Date'] });
  t.onTestFinished(() => {
    vi.useRealTimers();
  });
  return (minutes) => vi.setSystemTime(Date.now() + minutes * 60_000);
}

function models(calls: Call[]): string[] {
  return calls.map((call) => call.model).sort();
}

function promptsOf(calls: Call[], model: string): string[] {
  return calls.filter((call) => call.model === model).map((call) => call.prompt);
}

function attributed(number: number, evidence: string): RegExp {
  const other = number === 1 ? 2 : 1;
  return new RegExp(`hunter ${number}\\b(?:(?!hunter ${other}\\b)[\\s\\S])*${evidence}`, 'i');
}

function assertAnonymous(prompt: string): void {
  for (const model of [ALPHA, BRAVO, JUDGE]) {
    expect(prompt).not.toContain(model);
  }
}

test(
  'a user who sets three hunter models sees the first two hunt at once on the same commit in separate set-up worktrees, told to report candidates and file nothing',
  HANGS,
  async (t) => {
    const { target, calls, watched } = await panel(t, {});
    const setUp: string[] = [];
    target.context.ports.runSetup = async (_command, cwd) => {
      setUp.push(cwd);
      return { code: 0, stderr: '', timedOut: false };
    };
    let release: (() => void) | undefined;
    const scripted = target.context.ports.runAgent;
    target.context.ports.runAgent = async (recorder, request) => {
      if (release === undefined) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      } else {
        release();
      }
      return scripted(recorder, request);
    };

    expect(await watched.hunt(1)).toBe(false);

    expect(models(calls)).toStrictEqual([ALPHA, BRAVO]);
    const [first, second] = calls as [Call, Call];
    expect(first.cwd).not.toBe(second.cwd);
    expect(first.commit).toBe(second.commit);
    expect([...setUp].sort()).toStrictEqual([first.cwd, second.cwd].sort());
    for (const { prompt } of calls) {
      expect(prompt).toContain('candidate: none');
      expect(prompt).not.toContain('gh issue create');
      expect(prompt).toMatch(/write a test that reproduces it/);
    }
  },
);

test('a user whose hunters find bugs sees one debate by hunter number, and only what the judge approves filed, after the judge got the findings and arguments and no model names', async (t) => {
  const { target, calls, watched } = await panel(t, {
    [ALPHA]: [ALPHA_BUG, 'Argument: the bravo finding is wrong.\ncandidate: alpha crashes'],
    [BRAVO]: [BRAVO_BUG, 'Argument: the alpha finding is weak.\ncandidate: bravo loses work'],
    [JUDGE]: [APPROVED],
  });

  expect(await watched.hunt(2)).toBe(true);

  expect(target.created).toStrictEqual([
    {
      title: 'fix: alpha crashes',
      body: 'Body of fix: alpha crashes\n\nHunter 1 · `default` · `default`\nHunter 2 · `default` · `default`\nJudge · `default` · `default`',
      labels: ['status:todo', 'source:hunt', 'severity:high'],
    },
  ]);

  expect(calls.map((call) => call.model).slice(4)).toStrictEqual([JUDGE]);
  for (const model of [ALPHA, BRAVO]) {
    const [, debate] = promptsOf(calls, model);
    expect(debate).toMatch(attributed(1, 'Alpha evidence'));
    expect(debate).toMatch(attributed(2, 'Bravo evidence'));
    expect(debate).toMatch(/challenge/i);
    expect(debate).toMatch(/withdraw/i);
    expect(debate).not.toContain('gh issue create');
    assertAnonymous(debate!);
  }
  const [judged] = promptsOf(calls, JUDGE);
  expect(judged).toMatch(attributed(1, 'Alpha evidence'));
  expect(judged).toMatch(attributed(2, 'Bravo evidence'));
  expect(judged).toContain('the bravo finding is wrong');
  expect(judged).toContain('the alpha finding is weak');
  expect(judged).toMatch(/Approve up to 2 issues/);
  expect(judged).not.toContain('gh issue create');
  expect(judged).toMatch(/duplicate/);
  expect(judged).toMatch(/File only high and medium findings, not low ones\./);
  assertAnonymous(judged!);
});

test('a user whose hunters find no candidates sees no debate, no judge and no hunter at the next hunt on an unchanged base', async (t) => {
  const { calls, watched } = await panel(t, {});

  expect(await watched.hunt(1)).toBe(false);
  expect(await watched.hunt(1)).toBe(false);

  expect(models(calls)).toStrictEqual([ALPHA, BRAVO]);
});

test('a user who sets two hunter models sees the findings of the one hunter go straight to the judge', async (t) => {
  const { calls, watched } = await panel(
    t,
    { [ALPHA]: [ALPHA_BUG], [JUDGE]: [APPROVED] },
    { models: { hunter: [ALPHA, JUDGE] } },
  );

  expect(await watched.hunt(1)).toBe(true);

  expect(calls.map((call) => call.model)).toStrictEqual([ALPHA, JUDGE]);
  expect(calls[1]!.prompt).toContain('Alpha evidence');
});

test('a user who sets a list of one hunter model sees that model hunt and file as a single setting does', async (t) => {
  const { calls, watched } = await panel(t, { [ALPHA]: [FILED] }, { models: { hunter: [ALPHA] } });

  expect(await watched.hunt(1)).toBe(true);

  expect(calls.map((call) => call.model)).toStrictEqual([ALPHA]);
  expect(calls[0]!.prompt).toMatch(/gh issue create --repo github\.com\/acme\/tool/);
});

test('a user whose first hunter hits its quota sees the other findings judged with no debate, and only the limited hunter search the unchanged base after the back-off', async (t) => {
  const advance = fakeDate(t);
  const { calls, watched } = await panel(t, {
    [ALPHA]: [quota()],
    [BRAVO]: [BRAVO_BUG],
    [JUDGE]: [REJECTED],
  });

  await watched.hunt(1);
  expect(calls.map((call) => call.model).slice(2)).toStrictEqual([JUDGE]);
  expect(calls[2]!.prompt).toContain('Bravo evidence');

  calls.length = 0;
  await watched.hunt(1);
  expect(calls).toStrictEqual([]);

  advance(2);
  await watched.hunt(1);
  expect(models(calls)).toStrictEqual([ALPHA]);
});

test('a user whose hunter hits its quota twice sees it wait 1 minute and then 2 before it hunts again', async (t) => {
  const advance = fakeDate(t);
  const { calls, watched } = await panel(t, { [ALPHA]: [quota(), quota()] });
  const alphaRuns = (): number => promptsOf(calls, ALPHA).length;

  await watched.hunt(1);
  advance(1.1);
  await watched.hunt(1);
  expect(alphaRuns()).toBe(2);

  advance(1.1);
  await watched.hunt(1);
  expect(alphaRuns()).toBe(2);

  advance(1);
  await watched.hunt(1);
  expect(alphaRuns()).toBe(3);
});

test('a user whose hunter reports when its quota resets sees it hunt again only after that time', async (t) => {
  const advance = fakeDate(t);
  const { calls, watched } = await panel(t, { [ALPHA]: [quota(Date.now() + 30 * 60_000)] });

  await watched.hunt(1);
  advance(29);
  await watched.hunt(1);
  expect(promptsOf(calls, ALPHA)).toHaveLength(1);

  advance(2);
  await watched.hunt(1);
  expect(promptsOf(calls, ALPHA)).toHaveLength(2);
});

test('a user whose hunters all hit their quota sees no judge and no empty hunt, and both search again after the back-off', async (t) => {
  const advance = fakeDate(t);
  const { calls, watched } = await panel(t, { [ALPHA]: [quota()], [BRAVO]: [quota()] });

  expect(await watched.hunt(1)).toBe(false);
  expect(models(calls)).toStrictEqual([ALPHA, BRAVO]);

  advance(2);
  await watched.hunt(1);
  expect(models(calls)).toStrictEqual([ALPHA, ALPHA, BRAVO, BRAVO]);
});

test('a user whose hunter hits its quota in the debate sees the judge still get both findings', async (t) => {
  const { calls, watched } = await panel(t, {
    [ALPHA]: [ALPHA_BUG, quota()],
    [BRAVO]: [BRAVO_BUG, 'Kept.\ncandidate: bravo loses work'],
    [JUDGE]: [APPROVED],
  });

  expect(await watched.hunt(1)).toBe(true);

  const [judged] = promptsOf(calls, JUDGE);
  expect(judged).toContain('Alpha evidence');
  expect(judged).toContain('Bravo evidence');
});

test('a user whose judge hits its quota and who restarts the worker sees only the judge run on the kept findings and arguments, and nothing judged twice', async (t) => {
  const advance = fakeDate(t);
  const { target, calls, watched } = await panel(t, {
    [ALPHA]: [ALPHA_BUG, 'Argument: alpha stands.\ncandidate: alpha crashes'],
    [BRAVO]: [BRAVO_BUG, 'Argument: bravo stands.\ncandidate: bravo loses work'],
    [JUDGE]: [quota(), APPROVED],
  });

  expect(await watched.hunt(1)).toBe(false);
  expect(calls).toHaveLength(5);

  calls.length = 0;
  advance(2);
  const restarted = hunter(target.context);
  expect(await restarted.hunt(1)).toBe(true);
  expect(calls.map((call) => call.model)).toStrictEqual([JUDGE]);
  for (const kept of ['Alpha evidence', 'Bravo evidence', 'alpha stands', 'bravo stands']) {
    expect(calls[0]!.prompt).toContain(kept);
  }

  calls.length = 0;
  await hunter(target.context).hunt(1);
  expect(models(calls)).toStrictEqual([ALPHA, BRAVO]);
});

for (const failing of ['alpha', 'bravo']) {
  test(`a user whose creation of the ${failing} issue fails sees every approved issue filed once after a restart with no agent run`, async (t) => {
    const { target, calls, watched } = await panel(t, {
      [ALPHA]: [ALPHA_BUG],
      [BRAVO]: [BRAVO_BUG],
      [JUDGE]: [approval('fix: alpha crashes', 'fix: bravo loses work')],
    });
    const create = target.context.ports.createIssue;
    target.context.ports.createIssue = async (repo, title, body, options) => {
      if (title.includes(failing)) {
        throw new Error('GitHub is down');
      }
      return create(repo, title, body, options);
    };
    await watched.hunt(2);

    calls.length = 0;
    target.context.ports.createIssue = create;
    expect(await hunter(target.context).hunt(2)).toBe(true);

    expect(calls).toStrictEqual([]);
    expect(titles(target)).toStrictEqual(['fix: alpha crashes', 'fix: bravo loses work']);
  });
}

test('a user with one free place for two kept approved issues sees one filed now and the other at the next hunt with no agent run', async (t) => {
  const { target, calls, watched } = await panel(t, {
    [ALPHA]: [ALPHA_BUG],
    [BRAVO]: [BRAVO_BUG],
    [JUDGE]: [approval('fix: alpha crashes', 'fix: bravo loses work')],
  });
  const create = target.context.ports.createIssue;
  target.context.ports.createIssue = async () => {
    throw new Error('GitHub is down');
  };
  await watched.hunt(2);

  calls.length = 0;
  target.context.ports.createIssue = create;
  await watched.hunt(1);
  expect(titles(target)).toStrictEqual(['fix: alpha crashes']);

  await hunter(target.context).hunt(1);
  expect(titles(target)).toStrictEqual(['fix: alpha crashes', 'fix: bravo loses work']);
  expect(calls).toStrictEqual([]);
});

test('a user whose judge approves more issues than there are free places sees the surplus never filed', async (t) => {
  const { target, watched } = await panel(t, {
    [ALPHA]: [ALPHA_BUG],
    [JUDGE]: [approval('fix: alpha crashes', 'fix: alpha leaks')],
  });
  await watched.hunt(1);

  await watched.hunt(1);

  expect(titles(target)).toStrictEqual(['fix: alpha crashes']);
});

test('a user whose created issue was not yet recorded when filing failed sees it adopted, not created again', async (t) => {
  const { target, watched } = await panel(t, { [ALPHA]: [ALPHA_BUG], [JUDGE]: [APPROVED] });
  const create = target.context.ports.createIssue;
  target.context.ports.createIssue = async (repo, title, body, options) => {
    await create(repo, title, body, options);
    throw new Error('the reply from GitHub was lost');
  };
  await watched.hunt(1);

  target.context.ports.createIssue = create;
  target.context.ports.findIssue = async () => ({
    number: 9,
    url: 'https://github.com/acme/tool/issues/9',
  });
  expect(await hunter(target.context).hunt(1)).toBe(true);

  expect(titles(target)).toStrictEqual(['fix: alpha crashes']);
});

test('a user with severity high sees an approved medium finding left unfiled', async (t) => {
  const reply = approval('fix: alpha crashes').replace('"high"', '"medium"');
  const { target, watched } = await panel(t, { [ALPHA]: [ALPHA_BUG], [JUDGE]: [reply] });
  target.context.huntSeverity = () => 'high';

  expect(await watched.hunt(1)).toBe(false);

  expect(target.created).toStrictEqual([]);
});

test('a user whose judge reports when its quota resets and who restarts the worker sees no judge call before that time', async (t) => {
  const advance = fakeDate(t);
  const { target, calls, watched } = await panel(t, {
    [ALPHA]: [ALPHA_BUG],
    [JUDGE]: [quota(Date.now() + 30 * 60_000), APPROVED],
  });
  await watched.hunt(1);

  calls.length = 0;
  advance(29);
  await hunter(target.context).hunt(1);
  expect(calls).toStrictEqual([]);

  advance(2);
  await hunter(target.context).hunt(1);
  expect(calls.map((call) => call.model)).toStrictEqual([JUDGE]);
});

test('a user whose judge files the finding of one hunter sees only that hunter search the unchanged base again', async (t) => {
  const { calls, watched } = await panel(t, { [ALPHA]: [ALPHA_BUG], [JUDGE]: [APPROVED] });
  await watched.hunt(1);

  calls.length = 0;
  await watched.hunt(1);

  expect(models(calls)).toStrictEqual([ALPHA]);
});

test('a user whose pending judgement file is damaged sees the reason in the run log and the hunters search again', async (t) => {
  const { target, calls, watched } = await panel(t, {});
  const folder = join(target.context.repo.root, '.next-issue');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'hunt-judgement.json'), '{');
  const events: string[] = [];
  const { recorder } = target.context;
  const record = recorder.event.bind(recorder);
  vi.spyOn(recorder, 'event').mockImplementation((kind, data) => {
    events.push(kind);
    return record(kind, data);
  });

  await watched.hunt(1);

  expect(events).toContain('hunt.judgement.invalid');
  expect(models(calls)).toStrictEqual([ALPHA, BRAVO]);
});

test('a user whose Claude hunter is refused for a rate limit with a reset time sees it hunt again only after that time', async (t) => {
  const advance = fakeDate(t);
  const { target, calls, watched } = await panel(t, {});
  const bin = await tempDir();
  const events = [
    {
      type: 'rate_limit_event',
      rate_limit_info: { status: 'rejected', resetsAt: Math.ceil(Date.now() / 1000) + 1800 },
    },
    {
      type: 'assistant',
      parent_tool_use_id: null,
      error: 'rate_limit',
      message: {
        id: 'msg_1',
        content: [{ type: 'text', text: 'You have hit your limit.' }],
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    },
  ];
  const lines = events.map((event) => `echo '${JSON.stringify(event)}'`).join('\n');
  await writeFile(join(bin, 'claude'), `#!/bin/sh\ncat > /dev/null\n${lines}\n`);
  await chmod(join(bin, 'claude'), 0o755);
  const scripted = target.context.ports.runAgent;
  let refused = 0;
  target.context.ports.runAgent = async (recorder, request) => {
    if (request.model !== ALPHA || refused > 0) {
      return scripted(recorder, request);
    }
    refused += 1;
    return runAgent(recorder, {
      ...request,
      cli: 'claude',
      model: undefined,
      runtime: { env: { PATH: `${bin}:${process.env.PATH}` } },
    });
  };

  await watched.hunt(1);
  expect(refused).toBe(1);
  advance(29);
  await watched.hunt(1);
  expect(promptsOf(calls, ALPHA)).toHaveLength(0);

  advance(2);
  await watched.hunt(1);
  expect(promptsOf(calls, ALPHA)).toHaveLength(1);
});

type Change = [string, (panelled: Panel) => Promise<void>];

const CHANGES: Change[] = [
  [
    'the base commit',
    async ({ other }) => {
      await commit(other, 'b.txt');
      await git(other, 'push', '-q', 'origin', 'main');
    },
  ],
  [
    'the severity',
    async ({ target }) => {
      target.context.huntSeverity = () => 'high';
    },
  ],
  [
    'the hunt instructions',
    async ({ target }) => {
      const folder = join(target.context.repo.root, '.next-issue');
      await mkdir(folder, { recursive: true });
      await writeFile(join(folder, 'hunt.md'), 'Look only at the parser.\n');
    },
  ],
  [
    'the CLI',
    async ({ target }) => {
      target.context.claimCli = () => 'codex';
    },
  ],
  [
    'the hunter list',
    async ({ target }) => {
      target.context.config.models = {
        hunter: [ALPHA, BRAVO, CHARLIE, JUDGE],
      };
    },
  ],
];

for (const [changed, change] of CHANGES) {
  test(`a user who changes ${changed} while a judgement is pending sees the old findings dropped and the hunters search again`, async (t) => {
    const advance = fakeDate(t);
    const panelled = await panel(t, {
      [ALPHA]: [ALPHA_BUG],
      [BRAVO]: [NOTHING],
      [JUDGE]: [quota()],
    });
    const { calls, watched } = panelled;
    await watched.hunt(1);
    expect(promptsOf(calls, JUDGE)).toHaveLength(1);

    calls.length = 0;
    await change(panelled);
    advance(2);
    await watched.hunt(1);

    expect(models(calls)).toContain(ALPHA);
    expect(models(calls)).toContain(BRAVO);
    expect(models(calls)).not.toContain(JUDGE);
  });
}
