import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fencedLines, parseIssues } from './agent-reply.mts';
import { selectedParticipant } from './agents.mts';
import { refuseWhenStopped, runStopped } from '../shared/children.mts';
import { HUNT_SEVERITIES } from '../shared/config.mts';
import { minutesToMs } from '../shared/durations.mts';
import { message } from '../shared/errors.mts';
import { succeeded } from '../shared/exec.mts';
import { readTextIfPresent } from '../shared/files.mts';
import { hostOf, slug } from '../shared/gh.mts';
import { fetchBase, git, gitWithoutHooks, type Repo, resetHard, revision } from '../shared/git.mts';
import { claimedByDefault, type Context, withNotes } from './job.mts';
import { recordCommands } from './command-records.mts';
import { oneAtATime } from '../shared/lock.mts';
import { huntPrompt } from './prompts.mts';
import { attributed, keepTail, type Participant } from '../shared/text.mts';
import { baseChangesPrompt } from './base-refresh.mts';
import { hasAnswer, huntIssueBatches, savedSkipReason, waitingIssues } from './skip.mts';
import type { Issue } from '../shared/github.mts';
import { hasForeignMachineLabel } from '../shared/labels.mts';
import {
  huntInstructionsPath,
  readHuntCheckpoint,
  readState,
  savedIssues,
  type IssueState,
  writeHuntCheckpoint,
} from '../shared/state.mts';
import type { Hunter } from './watch.mts';
import { huntPath } from '../shared/worktree.mts';

type HuntWorktree = { path: string; commit: string; created?: boolean };

type HuntMemory = {
  emptyAt?: string;
  seenBase?: string;
  setUpFor?: string;
};

export async function huntWorktree(
  repo: Repo,
  base: string,
  remote: string,
): Promise<HuntWorktree> {
  const path = huntPath(repo);
  const target = await fetchBase(repo.root, base, remote);
  await git(repo.root, ['worktree', 'prune']);
  const created = !existsSync(join(path, '.git'));
  if (!created) {
    await resetHard(path, 'HEAD');
    await gitWithoutHooks(path, ['checkout', '--no-overwrite-ignore', '--detach', target]);
  } else {
    await gitWithoutHooks(repo.root, ['worktree', 'add', '--detach', path, target]);
  }
  return { path, commit: await revision(path), ...(created ? { created } : {}) };
}

async function setUpHunt(context: Context, path: string, commit: string): Promise<void> {
  const { config, recorder, ports } = context;
  const command = config.commands.setup;
  const setup = await recorder.step('setup', { cmd: command }, () =>
    ports.runSetup(command, path, minutesToMs(config.setupTimeoutMinutes)),
  );
  refuseWhenStopped();
  await ports.discardChanges(path, commit, undefined, {
    discardSubmoduleEdits: true,
    detach: true,
  });
  if (!succeeded(setup)) {
    recorder.event('setup.fail', {
      code: setup.code,
      timedOut: setup.timedOut === true,
      stderr: keepTail(setup.stderr.trim(), 2000),
    });
    throw new Error('the setup command failed in the hunt worktree');
  }
}

function isIssueOf(repo: Repo, url: string): boolean {
  const match = /^https:\/\/([^/]+)\/([^/]+\/[^/]+)\/issues\/\d+\/?$/i.exec(url);
  return (
    match?.[1]?.toLowerCase() === hostOf(repo) &&
    match[2]!.toLowerCase() === slug(repo).toLowerCase()
  );
}

async function obtainHuntWorktree(context: Context, memory: HuntMemory): Promise<HuntWorktree> {
  const { repo, config, base, ports } = context;
  const ready = await oneAtATime(repo.root, () => ports.huntWorktree(repo, base, config.remote));
  if (ready.created) {
    memory.setUpFor = undefined;
  }
  return ready;
}

async function ensureHuntSetUp(
  context: Context,
  memory: HuntMemory,
  { path, commit }: HuntWorktree,
): Promise<void> {
  const inputs = JSON.stringify([commit, context.config.commands.setup]);
  if (memory.setUpFor !== inputs) {
    memory.setUpFor = undefined;
    await setUpHunt(context, path, commit);
    memory.setUpFor = inputs;
  }
}

async function ensureHuntLabels(context: Context): Promise<void> {
  const { repo, config, ports } = context;
  const severityLabels = HUNT_SEVERITIES.map((severity) => `severity:${severity}`);
  for (const label of [config.labels.ready, config.labels.hunt, ...severityLabels]) {
    if (label.length > 0) {
      await ports.ensureLabel(repo, label);
    }
  }
}

async function briefed(
  context: Context,
  memory: HuntMemory,
  cwd: string,
  commit: string | undefined,
  prompt: string,
): Promise<string> {
  const seenBase = memory.seenBase ?? (await readHuntCheckpoint(context.repo));
  const briefing =
    seenBase !== undefined && commit !== undefined && seenBase !== commit
      ? await baseChangesPrompt(context.config.diffMaxChars, cwd, seenBase, commit)
      : '';
  return briefing === '' ? prompt : `${briefing}\n\n${prompt}`;
}

async function markSeen(context: Context, memory: HuntMemory, commit: string): Promise<void> {
  memory.seenBase = commit;
  await writeHuntCheckpoint(context.repo, commit);
}

function recordFiled(context: Context, text: string): boolean {
  const { repo, recorder } = context;
  const urls = parseIssues(text).filter((url) => isIssueOf(repo, url));
  for (const url of urls.length === 0 ? ['none'] : urls) {
    recorder.event('hunt.issue', { url });
  }
  return urls.length > 0;
}

export async function hunt(
  context: Context,
  count: number,
  memory: HuntMemory = {},
): Promise<boolean> {
  const { repo, config, recorder, ports } = context;
  const worktree = obtainHuntWorktree(context, memory);
  const commit = await worktree.then(
    (ready) => ready.commit,
    () => undefined,
  );
  const severity = context.huntSeverity();
  const cli = context.claimCli();
  const cliDefaulted = claimedByDefault(context, cli);
  const model = config.models.hunter ?? config.models.default;
  const instructionsRead = readTextIfPresent(huntInstructionsPath(repo.root));
  const inputs = await instructionsRead.then(
    (instructions) => JSON.stringify([commit, severity, instructions, cli, model]),
    () => undefined,
  );
  if (commit !== undefined && inputs !== undefined && inputs === memory.emptyAt) {
    recorder.event('hunt.skip', { reason: 'base unchanged' });
    return false;
  }
  return recorder.step('hunt', {}, async () => {
    const ready = await worktree;
    const cwd = ready.path;
    await ensureHuntSetUp(context, memory, ready);
    await ensureHuntLabels(context);
    const instructions = await instructionsRead;
    const hunter = selectedParticipant(cli, model);
    const prompt = await briefed(
      context,
      memory,
      cwd,
      commit,
      huntPrompt(
        instructions,
        config.labels.ready,
        config.labels.hunt,
        count,
        repo,
        severity,
        hunter,
      ),
    );
    const result = await ports.runAgent(recorder, {
      name: 'hunter',
      cwd,
      prompt: await withNotes(context, prompt, false),
      cli,
      cliDefaulted,
      model,
      timeoutMs: minutesToMs(config.agentTimeoutMinutes),
    });
    const participant = {
      model: result.model ?? hunter.model,
      thinking: result.thinking ?? hunter.thinking,
    };
    if (commit !== undefined) {
      await markSeen(context, memory, commit);
    }
    context.availableAgentCalls += 1;
    const filed = recordFiled(context, result.text);
    memory.emptyAt = filed ? undefined : inputs;
    for (const url of parseIssues(result.text).filter((url) => isIssueOf(repo, url))) {
      const number = /\/(\d+)\/?$/.exec(url)?.[1];
      if (number === undefined) {
        continue;
      }
      try {
        const issue = await ports.viewIssue(repo, Number(number));
        const body = withHunterAttribution(issue.body, participant);
        if (body !== issue.body) {
          await ports.editIssueBody(repo, Number(number), body);
        }
      } catch (error) {
        if (runStopped()) {
          throw error;
        }
        recorder.event('hunt.attribution-failed', {
          issue: Number(number),
          error: message(error),
        });
      }
    }
    return filed;
  });
}

function withHunterAttribution(body: string, participant: Participant): string {
  const line = attributed('Hunter', participant);
  const kept = fencedLines(body)
    .filter(({ line, fenced }) => fenced || !/^Hunter(?: · .*|\.?\s*)$/.test(line))
    .map(({ line }) => line)
    .join('\n')
    .trimEnd();
  return kept === '' ? line : `${kept}\n\n${line}`;
}

export function hunter(context: Context): Hunter & { busy: () => boolean } {
  const { repo, recorder, ports } = context;
  let hunting = false;
  const memory: HuntMemory = {};
  return {
    get cap() {
      return context.config.huntCap;
    },
    ready: async (running, failed) => {
      const { config } = context;
      const budget = Math.max(config.issueLimit, config.huntCap);
      const open = new Map<number, Issue>();
      const blockers = new Map<number, number[]>();
      const byAge = (left: Issue, right: Issue) => left.createdAt.localeCompare(right.createdAt);
      const countReady = (): Issue[] => {
        const movable = new Set(running);
        let previousSize: number;
        do {
          previousSize = movable.size;
          for (const [number, dependencies] of blockers) {
            if (
              !failed.has(number) &&
              dependencies.every((dependency) => movable.has(dependency))
            ) {
              movable.add(number);
            }
          }
        } while (movable.size > previousSize);
        return [...open.values()].filter(
          (issue) => movable.has(issue.number) && !running.has(issue.number),
        );
      };
      async function* batches(): AsyncGenerator<Issue[]> {
        yield* huntIssueBatches(ports, repo, config.labels, budget);
        if (countReady().length < config.huntCap) {
          yield* savedIssueBatch();
        }
        if (countReady().length < config.huntCap) {
          yield await waitingIssues(ports, repo, config, running, { includeUnready: true });
        }
      }
      const savedStates = new Map<number, IssueState | 'broken' | undefined>();
      const readSaved = async (number: number) => {
        if (!savedStates.has(number)) {
          savedStates.set(
            number,
            await readState(repo, number).catch((error: unknown) => {
              recorder.scope({ issue: number }).event('state.unreadable', {
                error: message(error),
              });
              return 'broken' as const;
            }),
          );
        }
        return savedStates.get(number);
      };
      async function* savedIssueBatch(): AsyncGenerator<Issue[]> {
        const issues: Issue[] = [];
        for (const number of await savedIssues(repo)) {
          if (open.has(number) || running.has(number) || failed.has(number)) {
            continue;
          }
          const saved = await readSaved(number);
          if (saved === undefined || saved === 'broken') {
            continue;
          }
          try {
            const log = recorder.scope({ issue: number });
            const issue = await recordCommands(log, () => ports.viewIssue(repo, number));
            if (issue.open && !hasForeignMachineLabel(issue.labels, saved.machineLabel)) {
              issues.push(issue);
            }
          } catch (error) {
            recorder.scope({ issue: number }).event('issue.unreadable', { error: message(error) });
          }
        }
        if (issues.length > 0) {
          yield issues;
        }
      }
      for await (const batch of batches()) {
        for (const issue of batch) {
          const { number } = issue;
          if (open.has(number) || running.has(number) || failed.has(number)) {
            continue;
          }
          const saved = await readSaved(number);
          if (
            saved === 'broken' ||
            savedSkipReason(issue, config, saved, await hasAnswer(context, issue, saved)) !==
              undefined
          ) {
            continue;
          }
          const references = saved === undefined ? await ports.openBlockers(repo, number) : [];
          open.set(number, issue);
          blockers.set(
            number,
            references.map((reference) => Number(/^#(\d+)$/.exec(reference)?.[1])),
          );
        }
        const ready = countReady();
        if (ready.length >= config.huntCap) {
          return ready.sort(byAge);
        }
      }
      return countReady().sort(byAge);
    },
    hunt: async (count) => {
      hunting = true;
      try {
        return await hunt(context, count, memory);
      } catch {
        recorder.record('hunt.end', {});
        return false;
      } finally {
        hunting = false;
      }
    },
    wait: (minutes, signal) => {
      recorder.event('hunt.wait', { minutes });
      return delay(minutesToMs(minutes), undefined, { signal }).catch(() => undefined);
    },
    busy: () => hunting,
  };
}
