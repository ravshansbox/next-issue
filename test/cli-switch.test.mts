import { expect, test } from 'vitest';
import { hunt } from '../src/worker/hunt.mts';
import { processIssue } from '../src/worker/pipeline.mts';
import { changes, HARNESS_COMMANDS, type Harness, harness, ISSUE, result } from './harness.mts';

function agentClis(target: Harness, onCall: () => void = () => undefined): string[] {
  const used: string[] = [];
  const runAgent = target.context.ports.runAgent;
  target.context.ports.runAgent = async (recorder, request) => {
    used.push(`${request.name} ${request.cli}`);
    onCall();
    return runAgent(recorder, request);
  };
  return used;
}

function requestChangesOnFirstReview(target: Harness): void {
  const reviewed = new Set<string>();
  const runAgent = target.context.ports.runAgent;
  target.context.ports.runAgent = async (recorder, request) => {
    const reply = await runAgent(recorder, request);
    const issue = /#(\d+)/.exec(request.prompt)?.[1] ?? '';
    if (request.name !== 'reviewer' || reviewed.has(issue)) {
      return reply;
    }
    reviewed.add(issue);
    return result(`reviewed\n\n\`\`\`json\n${JSON.stringify(changes('Add a test.'))}\n\`\`\``);
  };
}

test('a person who switches the CLI from pi to claude while an issue runs sees that issue run its reviewer, fixer, conflict fixer and check fixer with pi, and the issue claimed next run its implementer, reviewer and fixer with claude', async (t) => {
  const target = await harness(t, {
    config: { cli: 'pi', commands: { ...HARNESS_COMMANDS, testChanged: 'vitest --changed' } },
    merges: [['src/a.ts']],
    checkCodes: [0, 0, 0, 1],
  });
  requestChangesOnFirstReview(target);
  const used = agentClis(target, () => {
    target.context.claimCli = () => 'claude';
  });
  expect((await target.run()).outcome).toBe('done');
  const first = used.splice(0);
  expect(first).toStrictEqual([
    'qa pi',
    'implementer pi',
    'reviewer pi',
    'fixer pi',
    'reviewer pi',
    'fixer pi',
    'fixer pi',
    'reviewer pi',
  ]);
  expect((await processIssue(target.context, { ...ISSUE, number: 8 })).outcome).toBe('done');
  expect(used).toStrictEqual([
    'qa claude',
    'implementer claude',
    'reviewer claude',
    'fixer claude',
    'reviewer claude',
  ]);
});

test('a person who switches the CLI from pi to claude while a hunt runs sees that hunt keep pi and the next hunt run with claude', async (t) => {
  const target: Harness = await harness(t, {
    config: { cli: 'pi' },
    onEvent: (record) => {
      if (record.kind === 'hunt.start') {
        target.context.claimCli = () => 'claude';
      }
    },
  });
  const used = agentClis(target);
  await hunt(target.context, 1);
  await hunt(target.context, 1);
  expect(used).toStrictEqual(['hunter pi', 'hunter claude']);
});
