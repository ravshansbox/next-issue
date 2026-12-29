import { rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { expect, type TestContext, test } from 'vitest';
import type { Config } from '../src/shared/config.mts';
import { runAgent } from '../src/worker/agents.mts';
import type { Verdict } from '../src/worker/verdict.mts';
import { APPROVE, changes, type Harness, harness } from './harness.mts';
import { tempDir } from './temp-dir.mts';

type Reviewed = { target: Harness; prompts: string[] };

async function fakeClaudeCli(t: TestContext, reportedModel: string | undefined): Promise<string> {
  const folder = await tempDir();
  t.onTestFinished(() => rm(folder, { recursive: true, force: true }));
  const messages = [
    ...(reportedModel === undefined
      ? []
      : [{ type: 'system', subtype: 'init', model: reportedModel, session_id: 'session' }]),
    { type: 'result', subtype: 'success', is_error: false, result: 'done', modelUsage: {} },
  ];
  const lines = messages.map((message) => `printf '%s\\n' '${JSON.stringify(message)}'`);
  await writeFile(join(folder, 'claude'), `#!/bin/sh\ncat > /dev/null\n${lines.join('\n')}\n`, {
    mode: 0o755,
  });
  return folder;
}

async function reviewed(
  t: TestContext,
  reviewer: string | string[] | undefined,
  verdicts: Record<string, Verdict[]> = {},
  reportedModel?: string,
): Promise<Reviewed> {
  const target = await harness(t, {
    config: {
      cli: 'claude',
      maxPreApprovalReviewRounds: 2,
      maxPostApprovalReviewRounds: 2,
      models: (reviewer === undefined ? {} : { reviewer }) as Config['models'],
    },
  });
  const folder = await fakeClaudeCli(t, reportedModel);
  const prompts: string[] = [];
  const scripted = target.context.ports.runAgent;
  target.context.ports.runAgent = async (recorder, request) => {
    if (request.name !== 'reviewer') {
      return scripted(recorder, request);
    }
    prompts.push(request.prompt);
    const agent = await runAgent(recorder, {
      ...request,
      cwd: folder,
      runtime: { env: { PATH: `${folder}${delimiter}${process.env.PATH}` } },
    });
    const verdict = verdicts[String(request.model)]?.shift() ?? APPROVE;
    return { ...agent, text: `\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\`` };
  };
  return { target, prompts };
}

function reviewComments(target: Harness): string[] {
  return target.comments.filter((body) => body.startsWith('### next-issue · Review:'));
}

function headings(comment: string): string[] {
  return comment
    .split('\n')
    .slice(1)
    .filter((line) => /^(#{2,6} |\*\*.*\*\*$)/.test(line))
    .map((line) => line.replace(/^#+ |\*\*/g, ''));
}

test('a user with one reviewer sees its model and thinking level in a heading of the changes requested and the approved review comments', async (t) => {
  const { target } = await reviewed(t, 'opus:high', {
    'opus:high': [changes('Alpha finding.'), APPROVE],
  });

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  const comments = reviewComments(target);
  expect(comments).toHaveLength(2);
  expect(comments[0]).toMatch(/Review: changes requested/);
  expect(comments[1]).toMatch(/Review: approved/);
  for (const comment of comments) {
    expect(headings(comment)).toStrictEqual([expect.stringMatching(/`opus` · `high`$/)]);
  }
});

test('a user with one reviewer and no thinking level set sees only the model in the review comment heading', async (t) => {
  const { target } = await reviewed(t, 'opus', {}, 'claude-opus-reported');

  await target.run();

  expect(headings(reviewComments(target)[0]!)).toStrictEqual(['Reviewer · `opus`']);
});

test('a user with no reviewer model set sees the model that the CLI reports in the review comment', async (t) => {
  const { target } = await reviewed(t, undefined, {}, 'claude-opus-reported');

  await target.run();

  expect(headings(reviewComments(target)[0]!)).toStrictEqual(['Reviewer · `claude-opus-reported`']);
});

test('a user with no reviewer model set and a CLI that reports none sees a bare Reviewer heading in the review comment', async (t) => {
  const { target } = await reviewed(t, undefined);

  await target.run();

  expect(headings(reviewComments(target)[0]!)).toStrictEqual(['Reviewer']);
});

test('a user whose reviewer is a Bedrock ARN with no profile name sees only the thinking level in the review comment heading', async (t) => {
  const { target } = await reviewed(t, 'arn:aws:bedrock:us-east-1:123456789012::high');

  await target.run();

  expect(headings(reviewComments(target)[0]!)).toStrictEqual(['Reviewer · `high`']);
});

test('a user with three reviewers who find nothing sees each numbered with its model and thinking level and no judge heading in the review comment', async (t) => {
  const { target } = await reviewed(t, ['zulu-model:high', 'yankee-model', 'xray-model:max']);

  await target.run();

  expect(headings(reviewComments(target)[0]!)).toStrictEqual([
    'Reviewer 1 · `zulu-model` · `high`',
    'Reviewer 2 · `yankee-model`',
    'Reviewer 3 · `xray-model` · `max`',
  ]);
});

test('a user with two reviewers sees the verdict and findings of each under its own heading in the review comment, while no review prompt names a model or thinking level', async (t) => {
  const { target, prompts } = await reviewed(t, ['zulu-model:high', 'yankee-model:low'], {
    'zulu-model:high': [{ ...changes('Zulu finding.'), summary: 'Zulu summary.' }],
    'yankee-model:low': [{ ...changes('Yankee finding.'), summary: 'Yankee summary.' }],
  });

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  const comment = reviewComments(target)[0]!;
  expect(headings(comment)).toStrictEqual([
    'Reviewer 1 · `zulu-model` · `high`',
    'Reviewer 2 · `yankee-model` · `low`',
  ]);
  const [zulu, yankee] = comment.split('Reviewer 2 ·');
  expect(zulu).toContain('Zulu summary.');
  expect(zulu).toContain('Zulu finding.');
  expect(yankee).toContain('Yankee summary.');
  expect(yankee).toContain('Yankee finding.');
  for (const prompt of prompts) {
    expect(prompt).not.toMatch(/zulu-model|yankee-model|`(high|low)`/);
  }
});
