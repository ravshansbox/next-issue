import { hostname } from 'node:os';
import { evenWhenStopped, refuseWhenStopped } from '../shared/children.mts';
import { minutesToMs } from '../shared/durations.mts';
import { succeeded } from '../shared/exec.mts';
import { message } from '../shared/errors.mts';
import { escalateAndFinish } from './handover.mts';
import { type Context, type Finished, ROUND_CONTINUE, type Round, type Run } from './job.mts';
import type { Recorder } from './observe.mts';
import type { SetupResult } from './ports.mts';
import { keepTail } from '../shared/text.mts';
import { heldOnBase, unsettledNote } from './unsettled.mts';

export async function setUp(job: Run): Promise<Round> {
  await commitKeptEdits(job);
  const current = await job.context.ports.revision(job.worktree);
  const saved = setupStart(job, current);
  const edits =
    job.resumed && job.state.phase === 'claimed'
      ? await job.context.ports.saveEdits(job.worktree)
      : undefined;
  const setup = await restoreOnStop(job, saved, () => runSetup(job), edits);
  if (succeeded(setup)) {
    job.context.failedSetup = undefined;
    await putBack(job, saved, edits);
    return ROUND_CONTINUE;
  }
  countFailedSetup(job);
  return failSetup(job, setup, saved, unsettledBase(job), '', edits);
}

async function commitKeptEdits(job: Run): Promise<void> {
  const { context, state, worktree } = job;
  if (!job.handedOver || state.phase === 'claimed' || heldOnBase(state, context.base) !== '') {
    return;
  }
  await context.ports.commitAll(worktree, 'chore: edits left in the worktree', { hooks: false });
}

function countFailedSetup(job: Run): void {
  const { context, issue, log } = job;
  if (context.failedSetup !== undefined && context.failedSetup !== issue.number) {
    context.setupBroken = true;
    log.event('setup.stop', { reason: 'setup failed for two issues in a row' });
  }
  context.failedSetup = issue.number;
}

function setupStart(job: Run, current: string): string {
  const { resumed, state } = job;
  const committed = resumed && state.phase === 'claimed' && current === state.setupHead;
  return committed ? (state.setupBase ?? current) : current;
}

export async function setUpMergedBase(
  job: Run,
  when: string,
  saved: string,
): Promise<Finished | undefined> {
  const setup = await restoreOnStop(job, saved, () => runSetup(job));
  if (succeeded(setup)) {
    return undefined;
  }
  return failSetup(job, setup, saved, '', ` ${when}`);
}

async function restoreOnStop<T>(
  job: Run,
  saved: string,
  body: () => Promise<T>,
  edits?: string,
): Promise<T> {
  try {
    return await body();
  } catch (error) {
    await putBack(job, saved, edits);
    throw error;
  }
}

async function putBack(job: Run, saved: string, edits: string | undefined): Promise<void> {
  await evenWhenStopped(async () => {
    await job.context.ports.discardChanges(job.worktree, saved, job.branch);
    if (edits !== undefined) {
      await job.context.ports.restoreEdits(job.worktree, edits);
    }
  });
}

async function failSetup(
  job: Run,
  setup: SetupResult,
  saved: string,
  unsettled: string,
  when = '',
  edits?: string,
): Promise<Finished> {
  await putBack(job, saved, edits);
  return setupFailed(job, setup, unsettled, when);
}

async function runSetup(job: Run): Promise<SetupResult> {
  const { context, log, worktree } = job;
  const { config, ports } = context;
  const command = config.commands.setup;
  const setup = await log.step('setup', { cmd: command }, () =>
    ports.runSetup(command, worktree, minutesToMs(config.setupTimeoutMinutes)),
  );
  refuseWhenStopped();
  return setup;
}

export async function setUpMain(context: Context, log: Recorder): Promise<void> {
  const { config, ports, repo } = context;
  const command = config.commands.setup;
  try {
    const setup = await log.step('main-setup', { cmd: command }, () =>
      ports.runSetup(command, repo.root, minutesToMs(config.setupTimeoutMinutes)),
    );
    if (!succeeded(setup)) {
      log.event('main-setup.fail', failureDetails(setup));
    }
  } catch (error) {
    log.event('main-setup.fail', { error: message(error) });
  }
}

function failureDetails(setup: SetupResult) {
  return {
    code: setup.code,
    timedOut: setup.timedOut === true,
    stderr: keepTail(setup.stderr.trim(), 2000),
  };
}

async function setupFailed(
  job: Run,
  setup: SetupResult,
  unsettled: string,
  when = '',
): Promise<Finished> {
  const late = setup.timedOut === true;
  job.log.event('setup.fail', failureDetails(setup));
  if (unsettled !== '') {
    job.mainBroken = true;
    job.state.halted = true;
  }
  const note = late
    ? `The setup command did not finish in ${job.context.config.setupTimeoutMinutes} minutes${when}.`
    : `The setup command failed in the worktree${when}.`;
  const exit = late ? '' : ` with exit code ${setup.code}`;
  const where = ` It ran on \`${hostname()}\`${exit}. To find the error, look for the \`setup.fail\` event in \`.next-issue/worker.log\` on that machine. That log cuts long output; the run log in \`.next-issue/runs/\` holds up to the last 2000 characters of the error output.`;
  return escalateAndFinish(
    job,
    `${note}${where}${unsettled}`,
    late ? 'setup timeout' : 'setup failed',
  );
}

function unsettledBase(job: Run): string {
  const held = heldOnBase(job.state, job.context.base);
  return held === '' ? '' : unsettledNote(held, 'This resume ran the setup');
}
