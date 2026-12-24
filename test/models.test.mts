import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type TestContext, test } from 'vitest';
import type { Config } from '../src/shared/config.mts';
import { runAgent } from '../src/worker/agents.mts';
import { hunt } from '../src/worker/hunt.mts';
import { APPROVE, harness } from './harness.mts';
import { tempDir } from './temp-dir.mts';

test('a user who sets role CLIs sees those CLIs run with their model and thinking level', async (t) => {
  const target = await harness(t, {
    config: {
      cli: 'codex',
      models: {
        qa: 'pi:claude-opus-5-5:medium',
        implementer: 'pi:claude-opus-5-5:medium',
        reviewer: 'codex:gpt-5:xhigh',
        fixer: 'claude:opus:high',
        default: 'pi:provider:model:low',
      },
    },
    commits: ['pre-commit: fix the lint error', true],
    verdicts: [APPROVE],
  });
  const bin = await tempDir();
  const calls = join(bin, 'calls');
  for (const cli of ['pi', 'claude', 'codex']) {
    await writeFile(join(bin, cli), `#!/bin/sh\nprintf '${cli} %s\\n' "$*" >> "$CALLS"\n`, {
      mode: 0o755,
    });
  }
  const fakeAgent = target.context.ports.runAgent;
  target.context.ports.runAgent = async (recorder, request) => {
    await runAgent(recorder, {
      ...request,
      cwd: bin,
      runtime: { env: { PATH: `${bin}:${process.env.PATH}`, CALLS: calls } },
    });
    return fakeAgent(recorder, request);
  };
  const report = await target.run();
  expect(report.outcome, report.reason).toBe('done');
  await hunt(target.context, 1);
  const invoked = (await readFile(calls, 'utf8')).trim().split('\n');
  expect(invoked.length).toBe(5);
  expect(invoked[0]!).toMatch(/^pi .*--model claude-opus-5-5 --thinking medium$/);
  expect(invoked[1]!).toMatch(/^pi .*--model claude-opus-5-5 --thinking medium$/);
  expect(invoked[2]!).toMatch(/^claude .*--model opus --effort high$/);
  expect(invoked[3]!).toMatch(/^codex .*--model gpt-5 --config model_reasoning_effort="xhigh" -$/);
  expect(invoked[4]!).toMatch(/^pi .*--model provider:model --thinking low$/);

  target.context.config.models.hunter = 'provider:model:high';
  target.context.claimCli = () => 'codex';
  await hunt(target.context, 1);
  expect((await readFile(calls, 'utf8')).trim().split('\n').at(-1)!).toMatch(
    /^codex .*--model provider:model --config model_reasoning_effort="high" -$/,
  );

  target.context.config.models.hunter = 'pi:provider:model:medium';
  await hunt(target.context, 1);
  expect((await readFile(calls, 'utf8')).trim().split('\n').at(-1)!).toMatch(
    /^pi .*--model provider:model --thinking medium$/,
  );

  target.context.config.models.hunter = 'pi:provider:model:ultra';
  await expect(hunt(target.context, 1)).rejects.toThrow(
    /thinking level ultra .* not supported by pi/,
  );
});

async function modelsOf(
  t: TestContext,
  models: Config['models'],
): Promise<Record<string, unknown>> {
  const target = await harness(t, { config: { models }, verdicts: [APPROVE] });
  const used: Record<string, unknown> = {};
  const runAgent = target.context.ports.runAgent;
  target.context.ports.runAgent = async (recorder, request) => {
    used[request.name] = request.model;
    return runAgent(recorder, request);
  };
  await target.run();
  await hunt(target.context, 1);
  return used;
}

test('a user who sets a hunter model sees the hunter run with that model', async (t) => {
  const used = await modelsOf(t, { hunter: 'opus' });
  expect(used.hunter).toBe('opus');
});

test('a user who sets models.default sees each agent without its own model run with the default model', async (t) => {
  const used = await modelsOf(t, { default: 'opus', reviewer: 'fable' });
  expect(used).toStrictEqual({
    qa: 'opus',
    implementer: 'opus',
    reviewer: 'fable',
    hunter: 'opus',
  });
});

test('a user who sets no model sees each agent run with the default model of Claude Code', async (t) => {
  const used = await modelsOf(t, {});
  expect(used).toStrictEqual({
    qa: undefined,
    implementer: undefined,
    reviewer: undefined,
    hunter: undefined,
  });
});

test('a user who sets models.default with a thinking level sees each agent without its own model use both, and an agent with its own model use only its own', async (t) => {
  const used = await modelsOf(t, { default: 'opus:high', reviewer: 'fable' });
  expect(used).toStrictEqual({
    qa: 'opus:high',
    implementer: 'opus:high',
    reviewer: 'fable',
    hunter: 'opus:high',
  });
});

test('a user who sets models.qa sees the QA agent run with that model', async (t) => {
  const used = await modelsOf(t, { qa: 'a/qa', default: 'a/all', implementer: 'a/build' });
  expect(used.qa).toBe('a/qa');
});

test('a user who leaves models.qa unset sees the QA agent run with models.default while models.implementer is set', async (t) => {
  const used = await modelsOf(t, { default: 'a/all', implementer: 'a/build' });
  expect(used.qa).toBe('a/all');
});

test('a user who sets neither models.qa nor models.default sees the QA agent run with no chosen model while models.implementer is set', async (t) => {
  const used = await modelsOf(t, { implementer: 'a/build' });
  expect(used).toHaveProperty('qa', undefined);
});
