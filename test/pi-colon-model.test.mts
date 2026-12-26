import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { runAgent } from '../src/worker/agents.mts';
import { fakeClaudeForPi, text } from './fake-claude.mts';

for (const id of ['z-ai/glm-5.3:free', 'us.amazon.nova-pro-v1:0']) {
  test(`a user whose cli is claude and who sets pi:anthropic/${id} sees pi run with that whole model ID`, async (t) => {
    const fake = await fakeClaudeForPi([text('done')]);
    t.onTestFinished(fake.close);
    const path = join(fake.agentDir, 'models.json');
    const models = JSON.parse(await readFile(path, 'utf8'));
    models.providers.anthropic.models = [{ id, name: id }];
    await writeFile(path, JSON.stringify(models));

    await runAgent(fake.recorder, {
      ...fake.request,
      cli: 'claude',
      model: `pi:anthropic/${id}`,
    });

    expect(JSON.parse(fake.bodies[0]!).model).toBe(id);
  });
}
