import { rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { expect, test, type TestContext, vi } from 'vitest';
import type { Config } from '../src/shared/config.mts';
import { discardChanges, revision } from '../src/shared/git.mts';
import { AccountError, runAgent } from '../src/worker/agents.mts';
import { hunter, hunt, huntWorktree } from '../src/worker/hunt.mts';
import { clones } from './clones.mts';
import { type Harness, harness, ISSUE, type Plan, result } from './harness.mts';
import { tempDir } from './temp-dir.mts';

const ALPHA = 'alpha-model:high';
const BRAVO = 'bravo-model:low';
const JUDGE = 'judge-model:max';

const NOTHING = 'Nothing found.\ncandidate: none';
const ALPHA_BUG = 'Alpha evidence: alpha.test.mts fails.\ncandidate: alpha crashes';
const BRAVO_BUG = 'Bravo evidence: bravo.test.mts fails.\ncandidate: bravo loses work';

function approval(...titles: string[]): string {
  const issues = titles.map((title) => ({ title, severity: 'high', body: `Body of ${title}` }));
  return `Judged.\n\`\`\`json\n${JSON.stringify({ issues })}\n\`\`\``;
}

const APPROVED = approval('fix: alpha crashes');
const REJECTED = approval();

type Reply = string | Error;

type Call = { model: string; prompt: string; cwd: string; commit: string };

type Panel = {
  target: Harness;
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
  const { repo } = await clones();
  const bin = await tempDir();
  t.onTestFinished(() => rm(bin, { recursive: true, force: true }));
  const reply = JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'done',
    modelUsage: {},
  });
  await writeFile(join(bin, 'claude'), `#!/bin/sh\ncat > /dev/null\nprintf '%s\\n' '${reply}'\n`, {
    mode: 0o755,
  });
  const target = await harness(t, {
    ...plan,
    root: repo.root,
    config: {
      cli: 'claude',
      models: { hunter: [ALPHA, BRAVO, JUDGE] },
      ...config,
    },
  });
  const calls: Call[] = [];
  Object.assign(target.context.ports, { huntWorktree, discardChanges, revision });
  target.context.ports.runAgent = async (recorder, request) => {
    const model = String(request.model);
    calls.push({
      model,
      prompt: request.prompt,
      cwd: request.cwd,
      commit: await revision(request.cwd),
    });
    const answer = replies[model]?.shift() ?? (model === JUDGE ? REJECTED : NOTHING);
    if (answer instanceof Error) {
      throw answer;
    }
    const actual = await runAgent(recorder, {
      ...request,
      cwd: bin,
      runtime: { env: { PATH: `${bin}${delimiter}${process.env.PATH}` } },
    });
    return { ...result(answer), model: actual.model, thinking: actual.thinking };
  };
  return { target, calls, replies, watched: hunter(target.context) };
}

async function single(
  t: TestContext,
  config: Partial<Config>,
  reportedModel?: string,
  written: (line: string) => string = (line) => line,
): Promise<{ target: Harness; issues: Map<number, string> }> {
  const bin = await tempDir();
  t.onTestFinished(() => rm(bin, { recursive: true, force: true }));
  const messages = [
    ...(reportedModel === undefined
      ? []
      : [{ type: 'system', subtype: 'init', model: reportedModel, session_id: 'session' }]),
    { type: 'result', subtype: 'success', is_error: false, result: 'done', modelUsage: {} },
  ];
  const lines = messages.map((message) => `printf '%s\\n' '${JSON.stringify(message)}'`);
  await writeFile(join(bin, 'claude'), `#!/bin/sh\ncat > /dev/null\n${lines.join('\n')}\n`, {
    mode: 0o755,
  });
  const target = await harness(t, { config: { cli: 'claude', ...config } });
  const issues = new Map<number, string>();
  target.context.ports.viewIssue = async (_repo, number) => ({
    ...ISSUE,
    number,
    body: issues.get(number) ?? '',
    open: true,
  });
  target.context.ports.editIssueBody = async (_repo, number, body) => {
    issues.set(number, body);
  };
  target.context.ports.runAgent = async (recorder, request) => {
    target.prompts.push({ role: request.name, prompt: request.prompt });
    const actual = await runAgent(recorder, {
      ...request,
      cwd: bin,
      runtime: { env: { PATH: `${bin}${delimiter}${process.env.PATH}` } },
    });
    const instruction = request.prompt
      .split('\n')
      .find((line) => line.includes('include this line for the hunter:'));
    const line = /include this line for the hunter: (Hunter(?: · .+?)?)\.$/.exec(
      instruction ?? '',
    )?.[1];
    issues.set(9, `## Problem\n\nBroken.\n\n${written(line ?? '')}`);
    return { ...actual, text: 'Filed.\nissue: https://github.com/acme/tool/issues/9' };
  };
  return { target, issues };
}

function quota(): AccountError {
  return new AccountError('hunter', 'rate_limit', 'You have hit your limit.');
}

function fakeDate(t: TestContext): (minutes: number) => void {
  vi.useFakeTimers({ toFake: ['Date'] });
  t.onTestFinished(() => {
    vi.useRealTimers();
  });
  return (minutes) => vi.setSystemTime(Date.now() + minutes * 60_000);
}

function attributedTo(body: string, role: RegExp, model: string, thinking: string): void {
  const line = body
    .split('\n')
    .find(
      (text) =>
        role.test(text) && text.includes(`\`${model}\``) && text.includes(`\`${thinking}\``),
    );
  expect(line, body).toBeDefined();
}

function createdAt(target: Harness): string[] {
  return target.created.map((issue) => issue.body);
}

function promptsOf(calls: Call[], model: string): string[] {
  return calls.filter((call) => call.model === model).map((call) => call.prompt);
}

test('a user whose single hunter files an issue sees the hunter model and thinking level in the filed issue body with no judge entry', async (t) => {
  const { target, issues } = await single(t, { models: { hunter: 'solo-model:high' } });

  await hunt(target.context, 1);

  const prompt = target.prompts[0]!.prompt;
  const line = prompt
    .split('\n')
    .find(
      (text) => /Hunter/i.test(text) && text.includes('`solo-model`') && text.includes('`high`'),
    );
  expect(line, prompt).toBeDefined();
  expect(prompt).toMatch(/issue body/i);
  const body = issues.get(9)!;
  attributedTo(body, /Hunter/i, 'solo-model', 'high');
  expect(body).not.toMatch(/Judge/);
});

test('a user whose single hunter files an issue that cannot be read back sees the filed issue recorded and no hunt error', async (t) => {
  const { target } = await single(t, { models: { hunter: 'solo-model:high' } });
  target.context.ports.viewIssue = async () => {
    throw new Error('GitHub is down');
  };

  expect(await hunt(target.context, 1)).toBe(true);

  expect(target.events.filter((record) => record.kind === 'hunt.issue')).toMatchObject([
    { url: 'https://github.com/acme/tool/issues/9' },
  ]);
  expect(target.events.some((record) => record.kind === 'hunt.error')).toBe(false);
});

function attributionLines(body: string): string[] {
  return body.split('\n').filter((line) => /^(Hunter|Judge)\b/.test(line));
}

function promptedLine(target: Harness): string | undefined {
  return target.prompts[0]!.prompt.split('\n').find((line) =>
    line.includes('include this line for the hunter:'),
  );
}

test('a user whose single hunter has no model set and a CLI that reports none sees one bare Hunter line in the filed issue body', async (t) => {
  const { target, issues } = await single(t, {});

  await hunt(target.context, 1);

  expect(promptedLine(target)).toMatch(/include this line for the hunter: Hunter\.$/);
  expect(attributionLines(issues.get(9)!)).toStrictEqual(['Hunter']);
});

test('a user whose single hunter copies the closing full stop of the prompt sees one bare Hunter line in the filed issue body', async (t) => {
  const { target, issues } = await single(t, {}, undefined, (line) => `${line}.`);

  await hunt(target.context, 1);

  expect(attributionLines(issues.get(9)!)).toStrictEqual(['Hunter']);
});

test('a user whose single hunter writes two Hunter lines sees one attributed Hunter line in the filed issue body', async (t) => {
  const { target, issues } = await single(
    t,
    { models: { hunter: 'solo-model:high' } },
    undefined,
    (line) => `Hunter\n\n${line}`,
  );

  await hunt(target.context, 1);

  expect(attributionLines(issues.get(9)!)).toStrictEqual(['Hunter · `solo-model` · `high`']);
});

test('a user whose single hunter quotes a Hunter line in a code fence sees the quote kept in the filed issue body', async (t) => {
  const quoted = '```text\nHunter\nHunter · `quoted-model`\n```';
  const { target, issues } = await single(
    t,
    { models: { hunter: 'solo-model:high' } },
    undefined,
    (line) => `${quoted}\n\n${line}`,
  );

  await hunt(target.context, 1);

  expect(issues.get(9)).toBe(
    `## Problem\n\nBroken.\n\n${quoted}\n\nHunter · \`solo-model\` · \`high\``,
  );
});

test('a user whose single hunter has no model set and a CLI that reports its model sees one Hunter line with only that model in the filed issue body', async (t) => {
  const { target, issues } = await single(t, {}, 'claude-opus-reported');

  await hunt(target.context, 1);

  expect(attributionLines(issues.get(9)!)).toStrictEqual(['Hunter · `claude-opus-reported`']);
});

test('a user whose single hunter is a Bedrock ARN with no profile name sees one Hunter line with only the thinking level in the filed issue body', async (t) => {
  const { target, issues } = await single(t, {
    models: { hunter: 'arn:aws:bedrock:us-east-1:123456789012::high' },
  });

  await hunt(target.context, 1);

  expect(attributionLines(issues.get(9)!)).toStrictEqual(['Hunter · `high`']);
  expect(issues.get(9)).not.toContain('123456789012');
});

test('a user whose panel hunt files an issue sees each participating hunter and the judge with model and thinking level in the issue body, while debate and judging prompts name no model', async (t) => {
  const { target, calls, watched } = await panel(t, {
    [ALPHA]: [ALPHA_BUG, 'Argument: alpha stands.\ncandidate: alpha crashes'],
    [BRAVO]: [BRAVO_BUG, 'Argument: bravo stands.\ncandidate: bravo loses work'],
    [JUDGE]: [APPROVED],
  });

  expect(await watched.hunt(1)).toBe(true);

  const body = createdAt(target)[0]!;
  expect(body).toContain('Body of fix: alpha crashes');
  attributedTo(body, /Hunter/i, 'alpha-model', 'high');
  attributedTo(body, /Hunter/i, 'bravo-model', 'low');
  attributedTo(body, /Judge/i, 'judge-model', 'max');
  for (const model of [ALPHA, BRAVO]) {
    const debate = promptsOf(calls, model)[1]!;
    expect(debate).not.toMatch(/alpha-model|bravo-model|judge-model/);
    expect(debate).not.toMatch(/`[^`]+` · `[^`]+`/);
  }
  const [judged] = promptsOf(calls, JUDGE);
  expect(judged).not.toMatch(/alpha-model|bravo-model|judge-model/);
  expect(judged).not.toMatch(/`[^`]+` · `[^`]+`/);
});

test('a user whose panel hunt has one hunter that hit its quota sees the filed issue name only the hunter that ran and the judge', async (t) => {
  const { target, watched } = await panel(t, {
    [ALPHA]: [quota()],
    [BRAVO]: [BRAVO_BUG],
    [JUDGE]: [approval('fix: bravo loses work')],
  });

  expect(await watched.hunt(1)).toBe(true);

  const body = createdAt(target)[0]!;
  attributedTo(body, /Hunter/i, 'bravo-model', 'low');
  attributedTo(body, /Judge/i, 'judge-model', 'max');
  expect(body).not.toContain('alpha-model');
  expect(attributionLines(body)).toStrictEqual([
    'Hunter · `bravo-model` · `low`',
    'Judge · `judge-model` · `max`',
  ]);
});

test('a user whose judge hits its quota and who restarts the worker sees the filed issue name both hunters and the judge with their models and thinking levels', async (t) => {
  const advance = fakeDate(t);
  const { target, calls, watched } = await panel(t, {
    [ALPHA]: [ALPHA_BUG, 'Argument: alpha stands.\ncandidate: alpha crashes'],
    [BRAVO]: [BRAVO_BUG, 'Argument: bravo stands.\ncandidate: bravo loses work'],
    [JUDGE]: [quota(), APPROVED],
  });

  expect(await watched.hunt(1)).toBe(false);
  expect(createdAt(target)).toStrictEqual([]);

  calls.length = 0;
  advance(2);
  expect(await hunter(target.context).hunt(1)).toBe(true);

  expect(calls.map((call) => call.model)).toStrictEqual([JUDGE]);
  const body = createdAt(target)[0]!;
  attributedTo(body, /Hunter/i, 'alpha-model', 'high');
  attributedTo(body, /Hunter/i, 'bravo-model', 'low');
  attributedTo(body, /Judge/i, 'judge-model', 'max');
});

test('a user whose creation of a hunted issue fails sees the restarted filing put both hunters and the judge in the issue body with no agent run', async (t) => {
  const { target, calls, watched } = await panel(t, {
    [ALPHA]: [ALPHA_BUG],
    [BRAVO]: [BRAVO_BUG],
    [JUDGE]: [APPROVED],
  });
  const create = target.context.ports.createIssue;
  target.context.ports.createIssue = async () => {
    throw new Error('GitHub is down');
  };

  await watched.hunt(1);
  expect(createdAt(target)).toStrictEqual([]);

  calls.length = 0;
  target.context.ports.createIssue = create;
  expect(await hunter(target.context).hunt(1)).toBe(true);

  expect(calls).toStrictEqual([]);
  const body = createdAt(target)[0]!;
  attributedTo(body, /Hunter/i, 'alpha-model', 'high');
  attributedTo(body, /Hunter/i, 'bravo-model', 'low');
  attributedTo(body, /Judge/i, 'judge-model', 'max');
});
