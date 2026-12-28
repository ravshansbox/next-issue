import { rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { expect, type TestContext, test } from 'vitest';
import type { Config } from '../src/shared/config.mts';
import { runAgent } from '../src/worker/agents.mts';
import { changes, type Harness, harness, roles } from './harness.mts';
import { tempDir } from './temp-dir.mts';

const QA_TESTS = `Added a failing test.
commit: test: cover the missing flag
summary: add a failing test for the flag`;

function attributedTo(comment: string, role: RegExp, model: string, thinking: string): void {
  const line = comment
    .split('\n')
    .find(
      (text) =>
        role.test(text) && text.includes(`\`${model}\``) && text.includes(`\`${thinking}\``),
    );
  expect(line, comment).toBeDefined();
}

async function withRealAgent(
  t: TestContext,
  target: Harness,
  reportedModel?: string,
): Promise<void> {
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
  const scripted = target.context.ports.runAgent;
  target.context.ports.runAgent = async (recorder, request) => {
    const actual = await runAgent(recorder, {
      ...request,
      cwd: folder,
      runtime: { env: { PATH: `${folder}${delimiter}${process.env.PATH}` } },
    });
    const reply = await scripted(recorder, request);
    return { ...reply, model: actual.model, thinking: actual.thinking };
  };
}

function commentHeaded(target: Harness, heading: string): string {
  const [found] = target.comments.filter((body) => {
    const first = body.split('\n', 1)[0]!;
    return (
      first === `### next-issue · ${heading}` || first.startsWith(`### next-issue · ${heading} · `)
    );
  });
  expect(found, target.comments.join('\n\n')).toBeDefined();
  return found!;
}

test('a user whose QA agent commits tests sees the QA model and thinking level in the QA comment', async (t) => {
  const target = await harness(t, {
    config: { cli: 'claude', models: { qa: 'opus:high' } },
    qaText: QA_TESTS,
    checkCodes: [1, 0],
  });
  await withRealAgent(t, target);

  expect((await target.run()).outcome).toBe('done');

  attributedTo(commentHeaded(target, 'QA: committed'), /QA/, 'opus', 'high');
});

test('a user whose implementer commits sees the implementer model and thinking level in the implementer comment', async (t) => {
  const target = await harness(t, {
    config: { cli: 'claude', models: { implementer: 'opus:high' } },
  });
  await withRealAgent(t, target);

  expect((await target.run()).outcome).toBe('done');

  attributedTo(commentHeaded(target, 'Implementer: committed'), /Implementer/, 'opus', 'high');
});

test('a user whose fixer runs twice with different settings sees each fixer comment attributed to its own invocation', async (t) => {
  const target = await harness(t, {
    config: { cli: 'claude', models: { fixer: 'fable:low' } },
    commits: ['oxlint: x is never used', true],
    implementerText: ['summary: Adds the flag.\ncommit: feat: add the flag'],
    verdicts: [changes('Rename it.'), { summary: 'Good.', findings: [] }],
    fixerText: [
      'summary: Drops the unused x.\ncommit: feat: add the flag',
      'summary: Renames the flag.\ncommit: fix: rename the flag',
    ],
  });
  await withRealAgent(t, target);
  const run = target.context.ports.runAgent;
  let fixerCalls = 0;
  target.context.ports.runAgent = async (recorder, request) => {
    const reply = await run(recorder, request);
    if (request.name === 'fixer') {
      fixerCalls += 1;
      if (fixerCalls === 1) {
        target.context.config.models.fixer = 'sonnet:medium';
      }
    }
    return reply;
  };

  expect((await target.run()).outcome).toBe('done');

  attributedTo(commentHeaded(target, 'Fixer: fixed commit hook'), /Fixer/, 'fable', 'low');
  attributedTo(commentHeaded(target, 'Fixer: fixed review'), /Fixer/, 'sonnet', 'medium');
  expect(commentHeaded(target, 'Fixer: fixed commit hook')).not.toContain('sonnet');
  expect(commentHeaded(target, 'Fixer: fixed review')).not.toContain('fable');
});

test('a user whose fixer disputes a finding sees the fixer model and thinking level in the no-change comment', async (t) => {
  const target = await harness(t, {
    config: { cli: 'claude', models: { fixer: 'opus:high' } },
    verdicts: [changes('Rename it.'), { summary: 'Good.', findings: [] }],
    fixerText: ['unrelated: the name follows the convention'],
  });
  await withRealAgent(t, target);

  expect((await target.run()).outcome).toBe('done');

  attributedTo(commentHeaded(target, 'Fixer: no change'), /Fixer/, 'opus', 'high');
});

function firstLine(comment: string): string {
  return comment.split('\n', 1)[0]!;
}

const NAMELESS_ARN = 'arn:aws:bedrock:us-east-1:123456789012:';

test('a user whose QA model has no thinking level set sees only the model in the QA comment heading', async (t) => {
  const target = await harness(t, {
    config: { cli: 'claude', models: { qa: 'opus' } },
    qaText: QA_TESTS,
    checkCodes: [1, 0],
  });
  await withRealAgent(t, target);

  expect((await target.run()).outcome).toBe('done');

  expect(firstLine(commentHeaded(target, 'QA: committed'))).toBe(
    '### next-issue · QA: committed · `opus`',
  );
});

test('a user with no model set and a CLI that reports none sees the implementer comment heading end with the outcome', async (t) => {
  const target = await harness(t, { config: { cli: 'claude' } });
  await withRealAgent(t, target);

  expect((await target.run()).outcome).toBe('done');

  expect(firstLine(commentHeaded(target, 'Implementer: committed'))).toBe(
    '### next-issue · Implementer: committed',
  );
});

test('a user with no model set and a CLI that reports its model sees only that model in the implementer comment heading', async (t) => {
  const target = await harness(t, { config: { cli: 'claude' } });
  await withRealAgent(t, target, 'claude-opus-reported');

  expect((await target.run()).outcome).toBe('done');

  expect(firstLine(commentHeaded(target, 'Implementer: committed'))).toBe(
    '### next-issue · Implementer: committed · `claude-opus-reported`',
  );
});

test('a user whose Bedrock ARN has no profile name sees only the thinking level in the implementer comment heading', async (t) => {
  const target = await harness(t, {
    config: { cli: 'claude', models: { implementer: `${NAMELESS_ARN}:high` } },
  });
  await withRealAgent(t, target);

  expect((await target.run()).outcome).toBe('done');

  const comment = commentHeaded(target, 'Implementer: committed');
  expect(firstLine(comment)).toBe('### next-issue · Implementer: committed · `high`');
  expect(comment).not.toContain('123456789012');
});

test('a user whose Bedrock ARN ends at its resource type sees only the thinking level in the implementer comment heading', async (t) => {
  const arn = 'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/';
  const target = await harness(t, {
    config: { cli: 'claude', models: { implementer: `${arn}:high` } as Config['models'] },
  });
  await withRealAgent(t, target);

  expect((await target.run()).outcome).toBe('done');

  expect(firstLine(commentHeaded(target, 'Implementer: committed'))).toBe(
    '### next-issue · Implementer: committed · `high`',
  );
});

test('a user whose implementer uses a Bedrock inference profile ARN sees the thinking level without the full ARN or account id in the implementer comment', async (t) => {
  const arn = 'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123';
  const target = await harness(t, {
    config: { cli: 'claude', models: { implementer: `${arn}:high` } as Config['models'] },
  });
  await withRealAgent(t, target);

  expect((await target.run()).outcome).toBe('done');

  const comment = commentHeaded(target, 'Implementer: committed');
  const line = comment
    .split('\n')
    .find((text) => text.includes('Implementer') && text.includes('`high`'));
  expect(line, comment).toBeDefined();
  expect(line).not.toContain(arn);
  expect(line).not.toContain('123456789012');
  expect(line).toMatch(/`(?!default`)[^`]+` · `high`/);
  expect(comment).not.toContain('arn:aws:bedrock');
  expect(comment).not.toContain('123456789012');
});

test('a user with model attribution on other roles sees the review comment format unchanged and no standalone attribution comments', async (t) => {
  const target = await harness(t, {
    config: {
      cli: 'claude',
      models: { implementer: 'haiku', reviewer: 'sonnet:high' },
    },
  });
  await withRealAgent(t, target);

  expect((await target.run()).outcome).toBe('done');

  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer']);
  expect(target.comments).toHaveLength(3);
  for (const comment of target.comments) {
    expect(comment.startsWith('### next-issue · ')).toBe(true);
  }
  expect(commentHeaded(target, 'Review: approved')).toMatch(
    /^### next-issue · Review: approved\n\n### Reviewer · `sonnet` · `high`\n\nGood\./,
  );
  expect(firstLine(commentHeaded(target, 'Implementer: committed'))).toBe(
    '### next-issue · Implementer: committed · `haiku`',
  );
});
