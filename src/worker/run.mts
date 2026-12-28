import type { Args } from '../shared/args.mts';
import { recordCommands } from './command-records.mts';
import { type Cli, type Config, type HuntSeverity, loadConfig } from '../shared/config.mts';
import { minutesToMs } from '../shared/durations.mts';
import { evenWhenStopped } from '../shared/children.mts';
import { message } from '../shared/errors.mts';
import { withDefaultTimeout } from '../shared/exec.mts';
import { writeJson } from '../shared/files.mts';
import { slug } from '../shared/gh.mts';
import { detectRepo, type Repo } from '../shared/git.mts';
import { currentRepo, defaultBranch } from '../shared/github.mts';
import { removeHuntWorktrees } from '../shared/worktree.mts';
import { checkGitVersion } from './git-version.mts';
import { hunter } from './hunt.mts';
import type { Interrupts } from './interrupt.mts';
import type { Fields } from '../shared/render.mts';
import { type Switch, onOff } from './switch.mts';
import type { Context } from './job.mts';
import { type LiveConfig, liveConfig, liveHunter } from './live-config.mts';
import { exitCode, type Loop, type LoopResult } from './loop.mts';
import { Recorder } from './observe.mts';
import { pendingIssueBatch } from './pending.mts';
import { processIssue } from './pipeline.mts';
import { PORTS } from './ports.mts';
import { pruneRuns } from './prune-runs.mts';
import { count, type IssueReport, type RunSummary } from '../shared/summary.mts';
import { packageVersion } from '../shared/version.mts';
import { watchIssues } from './watch.mts';

export type RunControls = {
  interrupts: Interrupts;
  print?: (summary: RunSummary) => Promise<void>;
  onEvent?: (record: Fields) => void;
  output?: (text: string) => void;
  ended?: (summary: RunSummary) => void;
  hunting?: Switch;
  watching: Switch;
  lookNow?: () => AbortSignal;
  claimCli?: () => Cli | undefined;
  huntSeverity?: () => HuntSeverity | undefined;
  beforeClaim?: () => Promise<void>;
  beforeHunt?: () => Promise<void>;
  beforePass?: () => Promise<void>;
  onHunter?: (busy: () => boolean) => void;
  endingByPerson?: () => boolean;
};

export async function runRepo(root: string, args: Args, controls: RunControls): Promise<number> {
  const config = withFlags(args, await loadConfig(root, { sortFile: true }));
  return withDefaultTimeout(minutesToMs(config.commandTimeoutMinutes), () =>
    runWithConfig(root, args, controls, config),
  );
}

function withFlags(args: Args, loaded: Config): Config {
  return {
    ...loaded,
    cli: args.cli ?? loaded.cli,
    cliDefaulted: args.cli === undefined && loaded.cliDefaulted,
    huntSeverity: args.huntSeverity ?? loaded.huntSeverity,
  };
}

async function runWithConfig(
  root: string,
  args: Args,
  controls: RunControls,
  config: Config,
): Promise<number> {
  await checkGitVersion();
  const detected = await detectRepo(root, config.remote);
  const recorder = await Recorder.create(
    detected.root,
    controls.onEvent,
    undefined,
    controls.output,
  );
  try {
    const pruned = await pruneRuns(detected.root, config.keepRunDays);
    if (pruned > 0) {
      recorder.record('runs.pruned', { files: pruned, keepDays: config.keepRunDays });
    }
    const live = liveConfig(config, async () => withFlags(args, await loadConfig(root)), recorder);
    return await recordCommands(recorder, async () =>
      handle(args, live, await currentRepo(detected), recorder, controls),
    );
  } catch (error) {
    recorder.record('run.fail', { error: message(error) });
    throw error;
  } finally {
    await recorder.close();
  }
}

async function handle(
  args: Args,
  live: LiveConfig,
  repo: Repo,
  recorder: Recorder,
  controls: RunControls,
): Promise<number> {
  const { interrupts } = controls;
  const context = await startRun(live, repo, recorder, controls);

  const loop: Loop = {
    issues: async (running) => {
      await live.reread();
      return live.hold(() => pendingIssueBatch(context, running));
    },
    process: (issue, slot) => live.hold(() => processIssue(context, issue, slot)),
    stop: interrupts.afterIssue,
    beforeClaim: async () => {
      await controls.beforeClaim?.();
      await live.reread();
    },
    concurrency: () => live.latest().concurrency,
  };
  const print = controls.print ?? (async () => undefined);
  const { reports, stoppedAt, error, crash } = await watchRun(
    args,
    loop,
    context,
    controls,
    print,
    live,
  );
  recordLoopEnd(recorder, stoppedAt, interrupts.afterIssue(), error);

  if (crash === undefined && controls.endingByPerson?.() === true) {
    await evenWhenStopped(() => removeHunts(repo, recorder));
  }

  const summary = await endRun(recorder, reports);
  if (crash !== undefined) {
    throw crash.failure;
  }
  controls.ended?.(summary);
  return error === undefined ? exitCode(reports) : 1;
}

async function removeHunts(repo: Repo, recorder: Recorder): Promise<void> {
  try {
    for (const path of await removeHuntWorktrees(repo)) {
      recorder.event('hunt.worktree.kept', { path });
    }
  } catch (error) {
    recorder.event('hunt.worktree.remove-failed', { error: message(error) });
  }
}

export function watchRun(
  args: Args,
  loop: Loop,
  context: Context,
  controls: RunControls,
  print: (summary: RunSummary) => Promise<void>,
  live?: LiveConfig,
): Promise<LoopResult> {
  const { recorder } = context;
  const { interrupts } = controls;
  let passStart = recorder.summary();
  const hunt = hunter(context);
  controls.onHunter?.(() => hunt.busy());
  return watchIssues({
    ...loop,
    stop: () => loop.stop() || context.setupBroken === true,
    wait: async (minutes, woken) => {
      recorder.event('watch.wait', { minutes });
      passStart = recorder.summary();
      const slept = await interrupts.sleep(minutesToMs(minutes), woken);
      recorder.record('watch.wake');
      return slept;
    },
    passEnd: (issues) => print({ ...recorder.summary(passStart), issues }),
    unreadable: (error) => recorder.event('issues.unreadable', { error: message(error) }),
    unavailable: (issue, failure) =>
      recorder.event('agent.unavailable', { issue, role: failure.role, error: failure.error }),
    agentCalls: () => context.availableAgentCalls,
    hunter: live === undefined ? hunt : liveHunter(hunt, live),
    hunting: controls.hunting ?? onOff(args.hunt),
    watching: controls.watching,
    lookNow: controls.lookNow,
    beforeHunt: controls.beforeHunt,
    beforePass: controls.beforePass,
  });
}

function recordLoopEnd(
  recorder: Recorder,
  stoppedAt: number | undefined,
  stopped: boolean,
  error: unknown,
): void {
  if (stoppedAt !== undefined) {
    recorder.event('run.stop', { issue: stoppedAt });
  } else if (stopped) {
    recorder.event('run.stop', {});
  }
  if (error !== undefined) {
    recorder.event('issues.fail', { error: message(error) });
  }
}

async function startRun(
  live: LiveConfig,
  repo: Repo,
  recorder: Recorder,
  controls: RunControls,
): Promise<Context> {
  const config = live.current();
  const claimCli = (): Cli => controls.claimCli?.() ?? live.current().cli;
  const huntSeverity = (): HuntSeverity => controls.huntSeverity?.() ?? live.current().huntSeverity;
  const base = await defaultBranch(repo);
  recorder.event('run.start', {
    version: await packageVersion(),
    cli: claimCli(),
    model: config.models.default,
    huntSeverity: huntSeverity(),
    repo: slug(repo),
    base,
    log: recorder.logFile,
  });
  if (config.labels.ready.length === 0) {
    recorder.event('labels.ready.empty', {
      note: 'labels.ready is empty, so every open issue can be claimed',
    });
  }
  return {
    repo,
    get config() {
      const current = live.current();
      return controls.claimCli?.() === undefined ? current : { ...current, cliDefaulted: false };
    },
    claimCli,
    huntSeverity,
    base,
    stopAfterRound: controls.interrupts.afterRound,
    availableAgentCalls: 0,
    recorder,
    ports: PORTS,
  };
}

async function endRun(recorder: Recorder, reports: IssueReport[]): Promise<RunSummary> {
  recorder.event('run.end', {
    done: count(reports, 'done'),
    needsHuman: count(reports, 'needs-human'),
    failed: count(reports, 'error'),
    skipped: count(reports, 'skipped'),
    tokens: recorder.summary().total.total,
  });
  const summary: RunSummary = { ...recorder.summary(), issues: reports };
  await writeJson(recorder.summaryFile, summary);
  return summary;
}
