import { expect, test, type TestContext } from 'vitest';
import { runAgent as runClaude } from '../src/worker/agents.mts';
import { fakeClaude, text, toolUse } from './fake-claude.mts';
import { type Harness, harness } from './harness.mts';

async function implementerWithBackgroundCommand(t: TestContext, command: string): Promise<Harness> {
  const claude = await fakeClaude([
    toolUse('Bash', { command, description: 'Run it', run_in_background: true }),
    text('summary: Added the flag.\ncommit: feat(cli): add the flag'),
    text('The background command finished with no problem.'),
  ]);
  t.onTestFinished(claude.close);
  const target = await harness(t, { config: { agentTimeoutMinutes: 0.25 } });
  const { ports } = target.context;
  const scripted = ports.runAgent;
  ports.runAgent = (recorder, request) =>
    request.name === 'implementer'
      ? runClaude(recorder, {
          ...request,
          cli: 'claude',
          cwd: claude.root,
          runtime: claude.request.runtime,
        })
      : scripted(recorder, request);
  return target;
}

test('a user whose Claude Code implementer replies before its background command ends gets the commit subject of that reply', async (t) => {
  const target = await implementerWithBackgroundCommand(t, 'sleep 3');

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(target.messages.at(-1)).toBe('feat(cli): add the flag (#7)');
});

test('a user whose Claude Code implementer leaves a server running in the background gets the issue done', async (t) => {
  const target = await implementerWithBackgroundCommand(t, 'sleep 600');

  const report = await target.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(target.messages.at(-1)).toBe('feat(cli): add the flag (#7)');
});
