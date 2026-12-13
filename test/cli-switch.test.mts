import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hunt } from '../src/worker/hunt.mts';
import { processIssue } from '../src/worker/pipeline.mts';
import { APPROVE, changes, type Harness, harness, ISSUE } from './harness.mts';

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

test('a person who switches the CLI from pi to claude while an issue runs sees that issue run its reviewer, fixer, conflict fixer and check fixer with pi, and the issue claimed next run its implementer, reviewer and fixer with claude', async (t) => {
  const target = await harness(t, {
    config: { cli: 'pi' },
    verdicts: [changes('Add a test.'), APPROVE, changes('Add a test.'), APPROVE],
    merges: [['src/a.ts']],
    checkCodes: [0, 0, 1],
  });
  const used = agentClis(target, () => {
    target.context.claimCli = () => 'claude';
  });
  assert.equal((await target.run()).outcome, 'done');
  assert.deepEqual(used.splice(0), [
    'implementer pi',
    'reviewer pi',
    'fixer pi',
    'reviewer pi',
    'fixer pi',
    'fixer pi',
  ]);
  assert.equal((await processIssue(target.context, { ...ISSUE, number: 8 })).outcome, 'done');
  assert.deepEqual(used, [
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
  assert.deepEqual(used, ['hunter pi', 'hunter claude']);
});
