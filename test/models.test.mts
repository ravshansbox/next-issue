import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type TestContext, test } from 'node:test';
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
  assert.equal(report.outcome, 'done', report.reason);
  await hunt(target.context, 1);
  const invoked = (await readFile(calls, 'utf8')).trim().split('\n');
  assert.equal(invoked.length, 4);
  assert.match(invoked[0]!, /^pi .*--model claude-opus-5-5 --thinking medium$/);
  assert.match(invoked[1]!, /^claude .*--model opus --effort high$/);
  assert.match(invoked[2]!, /^codex .*--model gpt-5 --config model_reasoning_effort="xhigh" -$/);
  assert.match(invoked[3]!, /^pi .*--model provider:model --thinking low$/);

  target.context.config.models.hunter = 'provider:model:high';
  target.context.claimCli = () => 'codex';
  await hunt(target.context, 1);
  assert.match(
    (await readFile(calls, 'utf8')).trim().split('\n').at(-1)!,
    /^codex .*--model provider:model --config model_reasoning_effort="high" -$/,
  );

  target.context.config.models.hunter = 'pi:provider:model:medium';
  await hunt(target.context, 1);
  assert.match(
    (await readFile(calls, 'utf8')).trim().split('\n').at(-1)!,
    /^pi .*--model provider:model --thinking medium$/,
  );

  target.context.config.models.hunter = 'pi:provider:model:ultra';
  await assert.rejects(hunt(target.context, 1), /thinking level ultra .* not supported by pi/);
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
  assert.equal(used.hunter, 'opus');
});

test('a user who sets models.default sees each agent without its own model run with the default model', async (t) => {
  const used = await modelsOf(t, { default: 'opus', reviewer: 'fable' });
  assert.deepEqual(used, {
    implementer: 'opus',
    reviewer: 'fable',
    hunter: 'opus',
  });
});

test('a user who sets no model sees each agent run with the default model of Claude Code', async (t) => {
  const used = await modelsOf(t, {});
  assert.deepEqual(used, { implementer: undefined, reviewer: undefined, hunter: undefined });
});

test('a user who sets models.default with a thinking level sees each agent without its own model use both, and an agent with its own model use only its own', async (t) => {
  const used = await modelsOf(t, { default: 'opus:high', reviewer: 'fable' });
  assert.deepEqual(used, {
    implementer: 'opus:high',
    reviewer: 'fable',
    hunter: 'opus:high',
  });
});
