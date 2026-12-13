import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PORTS } from '../src/worker/ports.mts';
import { harness, ISSUE, roles } from './harness.mts';
import { tempDir } from './temp-dir.mts';

test('a user with commands in the config and no package.json gets the setup run in the new worktree, then setup, format, typecheck, lint and test run in that order as written before the push', async (t) => {
  const commands = {
    setup: 'cargo fetch --locked',
    format: 'cargo fmt --check',
    typecheck: 'cargo check',
    lint: 'cargo clippy -- -D warnings',
    test: 'cargo test',
  };
  const target = await harness(t, { config: { commands } });
  const report = await target.run();
  assert.equal(report.outcome, 'done');
  assert.deepEqual(target.setups, [commands.setup, commands.setup]);
  assert.deepEqual(target.checks, [
    { command: commands.format, head: '2' },
    { command: commands.typecheck, head: '2' },
    { command: commands.lint, head: '2' },
    { command: commands.test, head: '2' },
  ]);
  assert.deepEqual(
    target.events.filter((record) => record.kind === 'check.end').map((record) => record.cmd),
    [commands.format, commands.typecheck, commands.lint, commands.test],
  );
  assert.deepEqual(target.landed, ['2']);
  assert.equal(report.ciFixes, 0);
});

test('a user whose check fails gets the fixer with the command and its output, and the fixed change merged, checked again and pushed as one commit', async (t) => {
  const target = await harness(t, {
    checkCodes: [0, 0, 0, 1],
    implementerText: ['Done.\ncommit: feat: add the flag'],
    fixerText: 'commit: fix: make the test pass',
  });
  const report = await target.run();
  assert.equal(report.outcome, 'done');
  assert.deepEqual(roles(target), ['implementer', 'reviewer', 'fixer']);
  const fix = target.prompts.at(-1)!.prompt;
  assert.match(fix, /`npm run test` failed/);
  assert.match(fix, /npm run test broke/);
  assert.deepEqual(
    target.checks.map((entry) => `${entry.command}@${entry.head}`),
    ['format', 'typecheck', 'lint', 'test', 'format', 'typecheck', 'lint', 'test'].map(
      (script, index) => `npm run ${script}@${index < 4 ? 2 : 4}`,
    ),
  );
  assert.equal(target.baseMerges, 2);
  assert.deepEqual(target.landed, ['4']);
  assert.equal(report.ciFixes, 1);
  assert.match(target.messages.at(-1)!, /^feat: add the flag \(#7\)$/);
  assert.deepEqual(target.closed, [7]);
});

test('a user whose check keeps failing gets the issue handed over with the command named once the budget runs out, and nothing pushed', async (t) => {
  const target = await harness(t, {
    config: { maxCiFixes: 1 },
    checkCodes: [0, 0, 0, 1, 0, 0, 0, 1],
  });
  const report = await target.run();
  assert.equal(report.outcome, 'needs-human');
  assert.equal(report.reason, 'local checks failed: npm run test');
  assert.deepEqual(target.landed, []);
  assert.deepEqual(target.reverts, []);
  assert.deepEqual(roles(target), ['implementer', 'reviewer', 'fixer']);
  assert.match(target.comments.at(-1)!, /`npm run test` failed/);
  assert.match(target.comments.at(-1)!, /npm run test broke/);
  assert.equal(target.labels.at(-1)!.label, 'status:needs-human');
});

test('a user whose check does not finish in time gets the issue handed over with the timeout named once the budget runs out, and nothing pushed', async (t) => {
  const target = await harness(t, {
    config: { maxCiFixes: 0, checksTimeoutMinutes: 7 },
    checkCodes: ['timeout'],
  });
  const report = await target.run();
  assert.equal(report.outcome, 'needs-human');
  assert.equal(report.reason, 'local checks failed: npm run format');
  assert.deepEqual(target.landed, []);
  assert.deepEqual(roles(target), ['implementer', 'reviewer']);
  assert.match(target.comments.at(-1)!, /`npm run format` did not finish in 7 minutes/);
  assert.match(target.comments.at(-1)!, /npm run format hung/);
});

test('a user whose fixer calls the failed check unrelated gets the issue handed over and nothing pushed', async (t) => {
  const target = await harness(t, {
    checkCodes: [1],
    fixerText: 'unrelated: the test is broken on main',
  });
  const report = await target.run();
  assert.equal(report.outcome, 'needs-human');
  assert.equal(report.reason, 'unrelated failure');
  assert.deepEqual(target.landed, []);
  assert.match(target.comments.at(-1)!, /`npm run format`/);
});

test('a user who stops the run while a check runs gets nothing pushed, and the next run checks again before the push', async (t) => {
  const first = await harness(t, { stopNowDuringCheck: true });
  const report = await first.run();
  assert.equal(report.outcome, 'stopped');
  assert.deepEqual(first.landed, []);
  const saved = (await first.state())!;
  assert.equal(saved.phase, 'approved');
  assert.equal(saved.ciFixes, 0);
  const next = await harness(t, {
    root: first.context.repo.root,
    issue: { ...ISSUE, labels: ['status:in-review'] },
  });
  assert.equal((await next.run()).outcome, 'done');
  assert.deepEqual(roles(next), []);
  assert.equal(next.checks.length, 4);
  assert.deepEqual(next.landed, [next.checks[0]!.head]);
});

test('a user whose check command writes to stdout and stderr gets both in its output with the exit code', async () => {
  const result = await PORTS.runCheck('echo out; echo err >&2; exit 3', await tempDir(), 10_000);
  assert.equal(result.code, 3);
  assert.equal(result.timedOut, false);
  assert.match(result.output, /out\nerr/);
});

test('a user whose check command runs past its timeout gets it killed and reported as timed out', async () => {
  const started = Date.now();
  const result = await PORTS.runCheck('echo started; sleep 60', await tempDir(), 3_000);
  assert.equal(result.timedOut, true);
  assert.ok(Date.now() - started < 30_000);
  assert.match(result.output, /started/);
});
