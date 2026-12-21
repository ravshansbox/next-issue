import { refundIfCut, spendBudget } from './budget.mts';
import { evenWhenStopped, refuseWhenStopped } from '../shared/children.mts';
import { minutesToMs } from '../shared/durations.mts';
import { succeeded } from '../shared/exec.mts';
import { escalateCheckFix, fixRound } from './fix.mts';
import type { Finished, Run } from './job.mts';
import type { CheckResult } from './ports.mts';
import { writeState } from '../shared/state.mts';
import { CHECKS } from '../shared/config.mts';
import { outputBlock } from '../shared/text.mts';
import { setUpMergedBase } from './worktree-setup.mts';

export async function localChecks(job: Run): Promise<Finished | boolean> {
  const { context, state, worktree, branch } = job;
  const { ports, repo } = context;
  const change = await ports.revision(worktree);
  const setup = await setUpMergedBase(job, 'before the local checks', change);
  if (setup !== undefined) {
    return setup;
  }
  state.squashing = change;
  await writeState(repo, state);
  await ports.saveSetupOutput(worktree, change);
  let failed: Failed | undefined;
  try {
    failed = await runChecks(job, change);
  } finally {
    await evenWhenStopped(() => ports.discardChanges(worktree, change, branch));
    state.squashing = undefined;
    await writeState(repo, state);
  }
  return failed === undefined ? true : failedCheck(job, failed.command, failed.result);
}

interface Failed {
  command: string;
  result: CheckResult;
}

async function runChecks(job: Run, change: string): Promise<Failed | undefined> {
  const { context, log, worktree, branch } = job;
  const { config, ports } = context;
  const head = await ports.revision(worktree);
  for (const check of CHECKS) {
    const changed = check === 'test' && config.commands.testChanged !== undefined;
    const command =
      check === 'test'
        ? (config.commands.testChanged ?? config.commands.test)
        : config.commands[check];
    if (changed) {
      await ports.uncommit(worktree, change);
    }
    const result = await log.step('check', { cmd: command }, () =>
      ports.runCheck(
        command,
        worktree,
        minutesToMs(config.checksTimeoutMinutes),
        config.logMaxChars,
      ),
    );
    await evenWhenStopped(() =>
      ports.discardChanges(worktree, head, branch, { discardSubmoduleEdits: true }),
    );
    refuseWhenStopped();
    log.record('check.output', {
      cmd: command,
      code: result.code,
      timedOut: result.timedOut,
      output: result.output,
    });
    if (!succeeded(result) || result.timedOut) {
      return { command, result };
    }
  }
  return undefined;
}

function failure(job: Run, command: string, result: CheckResult): string {
  return result.timedOut
    ? `The local check \`${command}\` did not finish in ${job.context.config.checksTimeoutMinutes} minutes.`
    : `The local check \`${command}\` failed with code ${result.code}.`;
}

async function failedCheck(
  job: Run,
  command: string,
  result: CheckResult,
): Promise<Finished | false> {
  const { context, log } = job;
  const { config, base } = context;
  const note = failure(job, command, result);
  log.event('check.fail', { cmd: command, code: result.code, timedOut: result.timedOut });
  const exhausted = await spendBudget(
    job,
    'ciFixes',
    `${note} The limit of ${config.maxCiFixes} check fixes was reached, so the harness did not push the change to ${base}.${outputBlock(result.output)}`,
    `local checks failed: ${command}`,
  );
  if (exhausted) {
    return exhausted;
  }
  const fix = await refundIfCut(job, 'ciFixes', () =>
    fixRound(
      job,
      `${note} The harness runs it before the push to ${base}.`,
      result.output,
      [],
      'local',
    ),
  );
  if (!fix.committed) {
    return escalateCheckFix(job, fix.unrelated, `local checks (\`${command}\`)`);
  }
  return false;
}
