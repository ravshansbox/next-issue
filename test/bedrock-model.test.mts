import { readFile, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { expect, test, type TestContext } from 'vitest';
import type { Cli } from '../src/shared/config.mts';
import { runAgent } from '../src/worker/agents.mts';
import { Recorder } from '../src/worker/observe.mts';
import { tempDir } from './temp-dir.mts';

const BEDROCK_MODELS = [
  'us.anthropic.claude-haiku-4-5-20251001-v1:0',
  'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/abc123',
];

async function claudeArgumentsFor(t: TestContext, cli: Cli, model: string): Promise<string[]> {
  const folder = await tempDir();
  t.onTestFinished(() => rm(folder, { recursive: true, force: true }));
  const reply = JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'done',
    modelUsage: {},
  });
  await writeFile(
    join(folder, 'claude'),
    `#!/bin/sh\ncat > /dev/null\nprintf '%s\\n' "$@" > arguments\nprintf '%s\\n' '${reply}'\n`,
    { mode: 0o755 },
  );
  await writeFile(join(folder, 'pi'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  await runAgent(await Recorder.create(folder), {
    name: 'coder',
    cwd: folder,
    prompt: 'hi',
    cli,
    model,
    runtime: { env: { PATH: `${folder}${delimiter}${process.env.PATH}` } },
  });
  return (await readFile(join(folder, 'arguments'), 'utf8')).trimEnd().split('\n');
}

function valueOf(claudeArguments: string[], flag: string): string | undefined {
  const index = claudeArguments.indexOf(flag);
  return index === -1 ? undefined : claudeArguments[index + 1];
}

for (const model of BEDROCK_MODELS) {
  test(`a user who sets the Bedrock model ${model} sees claude run with that model and no effort`, async (t) => {
    const sent = await claudeArgumentsFor(t, 'claude', model);

    expect(valueOf(sent, '--model')).toBe(model);
    expect(sent).not.toContain('--effort');
  });

  test(`a user who sets the Bedrock model ${model} with a thinking level sees claude run with that model and effort`, async (t) => {
    const sent = await claudeArgumentsFor(t, 'claude', `${model}:high`);

    expect(valueOf(sent, '--model')).toBe(model);
    expect(valueOf(sent, '--effort')).toBe('high');
  });

  test(`a user whose cli is pi and who sets claude:${model} sees claude run with that model`, async (t) => {
    const sent = await claudeArgumentsFor(t, 'pi', `claude:${model}`);

    expect(valueOf(sent, '--model')).toBe(model);
    expect(sent).not.toContain('--effort');
  });
}

for (const cli of ['claude', 'pi'] as const) {
  test(`a user whose cli is ${cli} and who sets claude:us.anthropic.claude-sonnet-4-6 sees claude run with that model and no effort`, async (t) => {
    const sent = await claudeArgumentsFor(t, cli, 'claude:us.anthropic.claude-sonnet-4-6');

    expect(valueOf(sent, '--model')).toBe('us.anthropic.claude-sonnet-4-6');
    expect(sent).not.toContain('--effort');
  });
}

test('a user whose cli is claude and who sets amazon-bedrock/us.anthropic.claude-sonnet-4-6 sees an error naming it', async (t) => {
  const model = 'amazon-bedrock/us.anthropic.claude-sonnet-4-6';

  await expect(claudeArgumentsFor(t, 'claude', model)).rejects.toThrow(model);
});
