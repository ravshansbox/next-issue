import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type TestContext, test } from 'vitest';
import type { Config } from '../src/shared/config.mts';
import { runAgent } from '../src/worker/agents.mts';
import { hunt } from '../src/worker/hunt.mts';
import { APPROVE, changes, harness, result } from './harness.mts';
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
  const clis = await fakeClis();
  const fakeAgent = target.context.ports.runAgent;
  target.context.ports.runAgent = async (recorder, request) => {
    await runAgent(recorder, { ...request, cwd: clis.bin, runtime: { env: clis.env } });
    return fakeAgent(recorder, request);
  };
  const report = await target.run();
  expect(report.outcome, report.reason).toBe('done');
  await hunt(target.context, 1);
  const invoked = await clis.invoked();
  expect(invoked.length).toBe(5);
  expect(invoked[0]!).toMatch(/^pi .*--model claude-opus-5-5 --thinking medium$/);
  expect(invoked[1]!).toMatch(/^pi .*--model claude-opus-5-5 --thinking medium$/);
  expect(invoked[2]!).toMatch(/^claude .*--model opus --effort high$/);
  expect(invoked[3]!).toMatch(/^codex .*--model gpt-5 --config model_reasoning_effort="xhigh" -$/);
  expect(invoked[4]!).toMatch(/^pi .*--model provider:model --thinking low$/);

  target.context.config.models.hunter = 'provider:model:high';
  target.context.claimCli = () => 'codex';
  await hunt(target.context, 1);
  expect((await clis.invoked()).at(-1)!).toMatch(
    /^codex .*--model provider:model --config model_reasoning_effort="high" -$/,
  );

  target.context.config.models.hunter = 'pi:provider:model:medium';
  await hunt(target.context, 1);
  expect((await clis.invoked()).at(-1)!).toMatch(/^pi .*--model provider:model --thinking medium$/);

  target.context.config.models.hunter = 'pi:provider:model:ultra';
  await hunt(target.context, 1);
  expect((await clis.invoked()).at(-1)!).toMatch(
    /^pi (?!.*--thinking).*--model provider:model:ultra$/,
  );
});

async function fakeClis(): Promise<{
  bin: string;
  env: Record<string, string>;
  invoked: () => Promise<string[]>;
}> {
  const bin = await tempDir();
  const calls = join(bin, 'calls');
  for (const cli of ['pi', 'claude', 'codex']) {
    await writeFile(join(bin, cli), `#!/bin/sh\nprintf '${cli} %s\\n' "$*" >> "$CALLS"\n`, {
      mode: 0o755,
    });
  }
  return {
    bin,
    env: { PATH: `${bin}:${process.env.PATH}`, CALLS: calls },
    invoked: async () => (await readFile(calls, 'utf8')).trim().split('\n'),
  };
}

const LAUNCHED = {
  claude: /^claude (?!.*--effort).*--model opus( (?!.*--model).*)?$/,
  codex: /^codex (?!.*model_reasoning_effort).*--model gpt-5 -$/,
  pi: /^pi (?!.*--thinking).*--model claude-opus-5-5$/,
};

for (const [fallback, setting, launched] of [
  ['codex', 'claude:opus', LAUNCHED.claude],
  ['claude', 'codex:gpt-5', LAUNCHED.codex],
  ['claude', 'pi:claude-opus-5-5', LAUNCHED.pi],
] as const) {
  test(`a user whose cli is ${fallback} and who sets ${setting} sees the named CLI run with that model and no thinking level`, async (t) => {
    const target = await harness(t, {});
    const clis = await fakeClis();

    await runAgent(target.context.recorder, {
      name: 'coder',
      cwd: clis.bin,
      prompt: 'hi',
      cli: fallback,
      model: setting,
      runtime: { env: clis.env },
    });

    expect(await clis.invoked()).toStrictEqual([expect.stringMatching(launched)]);
  });
}

for (const [fallback, setting] of [
  ['claude', 'claude:'],
  ['pi', 'claude:'],
  ['claude', 'codex:'],
  ['claude', 'pi:'],
] as const) {
  test(`a user whose cli is ${fallback} and who sets ${setting} sees an error naming the missing model and no CLI run`, async (t) => {
    const target = await harness(t, {});
    const clis = await fakeClis();

    await expect(
      runAgent(target.context.recorder, {
        name: 'coder',
        cwd: clis.bin,
        prompt: 'hi',
        cli: fallback,
        model: setting,
        runtime: { env: clis.env },
      }),
    ).rejects.toThrow(`The setting ${setting} names no model.`);
    await expect(clis.invoked()).rejects.toThrow('ENOENT');
  });
}

test('a user who sets two-part settings in models.default and a reviewer list sees each named CLI run over the start --cli choice', async (t) => {
  const target = await harness(t, {
    config: {
      models: {
        default: 'claude:opus',
        reviewer: ['codex:gpt-5', 'pi:claude-opus-5-5'] as unknown as string,
      },
    },
  });
  target.context.claimCli = () => 'codex';
  const clis = await fakeClis();
  const fakeAgent = target.context.ports.runAgent;
  target.context.ports.runAgent = async (recorder, request) => {
    await runAgent(recorder, { ...request, cwd: clis.bin, runtime: { env: clis.env } });
    const reply = await fakeAgent(recorder, request);
    const verdict = { 'codex:gpt-5': changes('Weak finding.'), 'pi:claude-opus-5-5': APPROVE }[
      String(request.model)
    ];
    return verdict === undefined ? reply : result(`\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\``);
  };

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  const invoked = await clis.invoked();
  expect(invoked.toSorted()).toStrictEqual(
    [LAUNCHED.claude, LAUNCHED.claude, LAUNCHED.codex, LAUNCHED.pi].map((launched) =>
      expect.stringMatching(launched),
    ),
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
