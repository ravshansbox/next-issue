import { rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { expect, test, type TestContext } from 'vitest';
import type { Config } from '../src/shared/config.mts';
import { runAgent } from '../src/worker/agents.mts';
import { hunt } from '../src/worker/hunt.mts';
import { type Harness, harness, ISSUE } from './harness.mts';
import { tempDir } from './temp-dir.mts';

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

function attributedTo(body: string, role: RegExp, model: string, thinking: string): void {
  const line = body
    .split('\n')
    .find(
      (text) =>
        role.test(text) && text.includes(`\`${model}\``) && text.includes(`\`${thinking}\``),
    );
  expect(line, body).toBeDefined();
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
