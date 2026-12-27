import { hostname } from 'node:os';
import { expect, test } from 'vitest';
import { HARNESS_COMMANDS, harness, ISSUE, roles, SAVED } from './harness.mts';

test('the worker runs commands.setup of the config in the new worktree, again after the merge of the base and again before the local checks', async (t) => {
  const target = await harness(t, {
    config: { commands: { ...HARNESS_COMMANDS, setup: 'make deps' } },
  });
  expect((await target.run()).outcome).toBe('done');
  expect(target.setups).toStrictEqual(['make deps', 'make deps', 'make deps']);
});

test('the worker hands the issue to a person when the setup command fails', async (t) => {
  const target = await harness(t, { setupCode: 1 });
  const report = await target.run();
  expect(report.reason).toBe('setup failed');
  expect(roles(target)).toStrictEqual([]);
});

test('the worker hands the issue to a person when the setup command does not finish', async (t) => {
  const target = await harness(t, {
    config: { setupTimeoutMinutes: 5 },
    setupCode: 1,
    setupTimedOut: true,
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('setup timeout');
  expect(target.labels.at(-1)?.label).toBe('status:needs-human');
  expect(roles(target)).toStrictEqual([]);
});

for (const [ending, timedOut, detail] of [
  ['fails', false, /(exit|code)\D{0,20}\b42\b/i],
  ['does not finish', true, /did not finish in 5 minutes/],
] as const) {
  test(`a user whose setup command ${ending} reads in the hand-over comment how and on which machine it ended and where to find the error, without its output or local paths`, async (t) => {
    const target = await harness(t, { config: { setupTimeoutMinutes: 5 } });
    target.context.ports.runSetup = async () => ({
      code: 42,
      stderr: 'registry token s3cr3t-token rejected\n  at /home/someone/private/.npmrc',
      timedOut,
    });
    await target.run();
    const comment = target.comments.at(-1) ?? '';
    expect(comment).toMatch(detail);
    expect(comment.toLowerCase()).toContain(hostname().toLowerCase());
    expect(comment).toContain('.next-issue/worker.log');
    expect(comment).toContain('setup.fail');
    expect(comment).toContain('.next-issue/runs/');
    expect(comment).not.toContain('s3cr3t-token');
    expect(comment).not.toContain('/home/someone/private');
    expect(comment).not.toContain(target.context.repo.root);
  });
}

test('a user who resumes an issue with a change landed on main and whose setup command fails gets the issue handed over and the base left unsettled', async (t) => {
  const target = await harness(t, {
    issue: { ...ISSUE, labels: ['status:in-review'] },
    saved: { ...SAVED, landed: ['0'] },
    setupCode: 1,
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('setup failed');
  expect(report.halt).toBe(undefined);
  expect((await target.state())?.landed).toStrictEqual(['0']);
  expect(target.comments.at(-1) ?? '').toMatch(
    /landed commit is on `main`.*checks were not awaited/s,
  );
});

test('a user who resumes an issue with a push to main saved and whose setup command times out gets the base left unsettled', async (t) => {
  const target = await harness(t, {
    issue: { ...ISSUE, labels: ['status:in-review'] },
    saved: { ...SAVED, pushing: '9' },
    setupCode: 1,
    setupTimedOut: true,
  });
  const report = await target.run();
  expect(report.reason).toBe('setup timeout');
  expect(report.halt).toBe(undefined);
});

test('a user who resumes an issue whose saved revert reached main and whose setup command fails gets the base left unsettled with no revert', async (t) => {
  const target = await harness(t, {
    issue: { ...ISSUE, labels: ['status:in-review'] },
    saved: { ...SAVED, landed: ['2'], reverting: '3' },
    setupCode: 1,
  });
  const report = await target.run();
  expect(report.outcome).toBe('needs-human');
  expect(report.reason).toBe('setup failed');
  expect(report.halt).toBe(undefined);
  expect(target.reverts).toStrictEqual([]);
  expect(target.comments.at(-1) ?? '').toMatch(/revert may be on `main`/);
});
