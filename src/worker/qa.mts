import { parseCommitSubject, parseNoTests } from './agent-reply.mts';
import { type CheckResult } from './ports.mts';
import { refundIfCut, spendBudget } from './budget.mts';
import { evenWhenStopped, refuseWhenStopped } from '../shared/children.mts';
import { minutesToMs } from '../shared/durations.mts';
import { succeeded } from '../shared/exec.mts';
import { commitWork, escalateCheckFix, fixRound } from './fix.mts';
import { escalateAndFinish } from './handover.mts';
import { type Finished, holdFiles, type Run, runRole, titleSubject } from './job.mts';
import { qaPrompt } from './prompts.mts';
import { hasLabel, NO_FAILING_TEST_LABEL } from '../shared/labels.mts';
import { outputBlock } from '../shared/text.mts';
import { writeState } from '../shared/state.mts';
import { testCommand } from '../shared/config.mts';

type TestRun = CheckResult & { command: string };

export async function prepareQa(job: Run): Promise<Finished | undefined> {
  const { context, issue, log, state, worktree, comments, reply } = job;
  const { repo, ports } = context;
  if (hasLabel(issue.labels, NO_FAILING_TEST_LABEL)) {
    return undefined;
  }
  if (state.qaReply !== undefined) {
    if (parseNoTests(state.qaReply) !== undefined || state.qaRed === true) {
      return undefined;
    }
    if (reply.length === 0 || state.qaAnswered === true) {
      return requireRed(job);
    }
  }
  const before = await ports.revision(worktree);
  const undoAgent = await holdFiles(job, before);
  const result = await log.step('qa', {}, () =>
    runRole(
      job,
      'qa',
      qaPrompt(
        issue,
        comments,
        reply,
        testCommand(context.config.commands),
        context.config.commands.testChanged === undefined,
      ),
    ),
  );
  if (parseNoTests(result.text) !== undefined) {
    await evenWhenStopped(undoAgent);
    refuseWhenStopped();
    state.qaReply = result.text;
    await writeState(repo, state);
    return undefined;
  }
  const subject = parseCommitSubject(result.text, titleSubject('test', issue));
  const committed = await commitWork(job, before, subject, 'qa', {
    commit: (cwd, message, format) => ports.commitAll(cwd, message, { format, hooks: false }),
    note: { agent: 'QA', outcome: 'committed', reply: result.text },
  });
  if (!committed && state.qaReply !== undefined) {
    state.qaAnswered = true;
    await writeState(repo, state);
    return requireRed(job);
  }
  if (!committed) {
    return escalateAndFinish(
      job,
      `The QA agent made no change and did not reply \`no-tests: <reason>\`.\n\n${result.text}`,
      'no QA commit',
    );
  }
  state.qaReply = result.text;
  state.qaAnswered = reply.length > 0;
  state.qaHead = await ports.revision(worktree);
  await writeState(repo, state);
  return requireRed(job);
}

async function requireRed(job: Run): Promise<Finished | undefined> {
  const { context, log, state } = job;
  const { config } = context;
  const result = await runTest(job, 'qa', testCommand(config.commands));
  if (result.timedOut) {
    return escalateAndFinish(
      job,
      `The QA test command \`${result.command}\` did not finish in ${config.checksTimeoutMinutes} ${config.checksTimeoutMinutes === 1 ? 'minute' : 'minutes'} before the implementer started.${outputBlock(result.output)}`,
      'QA test timeout',
    );
  }
  if (succeeded(result)) {
    return escalateAndFinish(
      job,
      `The test command \`${result.command}\` passed after QA, so no test failed before the implementer started.`,
      'QA tests pass',
    );
  }
  log.event('qa.red', { cmd: result.command, code: result.code });
  state.qaRed = true;
  state.qaRedOutput = result.output;
  await writeState(context.repo, state);
  return undefined;
}

export function qaRedOutput(job: Run): string | undefined {
  return hasLabel(job.issue.labels, NO_FAILING_TEST_LABEL) ? undefined : job.state.qaRedOutput;
}

export async function verifyImplementer(job: Run): Promise<Finished | undefined> {
  const { context, state, worktree } = job;
  const { ports, config } = context;
  const command = testCommand(config.commands);
  if (state.testedHead === (await ports.revision(worktree))) {
    return undefined;
  }
  for (;;) {
    const result = await runTest(job, 'implementer', command);
    if (succeeded(result)) {
      state.testedHead = await ports.revision(worktree);
      await writeState(context.repo, state);
      return undefined;
    }
    const finished = await failedTest(job, result);
    if (finished !== undefined) {
      return finished;
    }
  }
}

async function failedTest(job: Run, result: TestRun): Promise<Finished | undefined> {
  const { context, log } = job;
  const { config } = context;
  const note = result.timedOut
    ? `The test command \`${result.command}\` did not finish in ${config.checksTimeoutMinutes} ${config.checksTimeoutMinutes === 1 ? 'minute' : 'minutes'}.`
    : `The test command \`${result.command}\` failed with code ${result.code}.`;
  log.event('check.fail', {
    cmd: result.command,
    code: result.code,
    timedOut: result.timedOut,
  });
  const exhausted = await spendBudget(
    job,
    'ciFixes',
    `${note} The limit of ${config.maxCiFixes} test fixes was reached, so the issue did not reach the reviewer.${outputBlock(result.output)}`,
    `tests failed: ${result.command}`,
  );
  if (exhausted) {
    return exhausted;
  }
  const fix = await refundIfCut(job, 'ciFixes', () =>
    fixRound(
      job,
      `${note} The harness runs it after the implementer and before the reviewer starts.`,
      result.output,
      [],
      'tests',
    ),
  );
  if (!fix.committed) {
    return escalateCheckFix(job, fix.unrelated, `tests (\`${result.command}\`)`);
  }
  return undefined;
}

async function runTest(job: Run, stage: 'qa' | 'implementer', command: string): Promise<TestRun> {
  const { context, log, worktree, branch } = job;
  const { config, ports } = context;
  const head = await ports.revision(worktree);
  if (config.commands.testChanged !== undefined) {
    await ports.uncommit(worktree, head, context.base, config.remote);
  }
  const result = await log.step('check', { cmd: command, stage }, () =>
    ports.runCheck(command, worktree, minutesToMs(config.checksTimeoutMinutes), config.logMaxChars),
  );
  await evenWhenStopped(() =>
    ports.discardChanges(worktree, head, branch, { discardSubmoduleEdits: true }),
  );
  refuseWhenStopped();
  log.record('check.output', {
    cmd: command,
    stage,
    code: result.code,
    timedOut: result.timedOut,
    output: result.output,
  });
  return { ...result, command };
}
