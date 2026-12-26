import { expect, test } from 'vitest';
import { runAgent } from '../src/worker/agents.mts';
import { DROPPED, fakeOpenAi, text } from './fake-openai.mts';
import { harness, roles } from './harness.mts';

test('a user whose codex implementer loses its model stream gets the agent run again and the issue done', async (t) => {
  const fake = await fakeOpenAi([DROPPED, DROPPED, text('commit: fix: the thing')]);
  t.onTestFinished(fake.close);
  const target = await harness(t);
  const { ports } = target.context;
  const fakeAgent = ports.runAgent;
  ports.runAgent = (recorder, request) => {
    if (request.name !== 'implementer') {
      return fakeAgent(recorder, request);
    }
    target.prompts.push({ role: request.name, prompt: request.prompt });
    return runAgent(recorder, {
      ...request,
      cli: 'codex',
      model: undefined,
      cwd: fake.root,
      runtime: fake.request.runtime,
    });
  };

  const report = await target.run();

  expect([report.outcome, report.reason]).toStrictEqual(['done', undefined]);
  expect(roles(target).filter((role) => role === 'implementer')).toHaveLength(2);
}, 30_000);
