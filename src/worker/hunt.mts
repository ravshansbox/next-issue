import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseIssues } from './agent-reply.mts';
import { HUNT_SEVERITIES, type HuntSeverity } from '../shared/config.mts';
import { minutesToMs } from '../shared/durations.mts';
import { message } from '../shared/errors.mts';
import { readTextIfPresent } from '../shared/files.mts';
import { hostOf, slug } from '../shared/gh.mts';
import { fetchBase, git, type Repo, resetHard, revision } from '../shared/git.mts';
import { type Context, withNotes } from './job.mts';
import { recordCommands } from './command-records.mts';
import { oneAtATime } from '../shared/lock.mts';
import { huntPrompt } from './prompts.mts';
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
import { gitWithoutHooks, huntPath } from '../shared/worktree.mts';

type HuntWorktree = { path: string; commit: string };

type HuntMemory = { emptyAt?: { commit: string; severity: HuntSeverity }; seenBase?: string };

export async function huntWorktree(
  repo: Repo,
  base: string,
  remote: string,
): Promise<HuntWorktree> {
  const path = huntPath(repo);
  const target = await fetchBase(repo.root, base, remote);
  await git(repo.root, ['worktree', 'prune']);
  if (existsSync(join(path, '.git'))) {
    await resetHard(path, 'HEAD');
    await gitWithoutHooks(path, ['checkout', '--no-overwrite-ignore', '--detach', target]);
  } else {
    await gitWithoutHooks(repo.root, ['worktree', 'add', '--detach', path, target]);
  }
  return { path, commit: await revision(path) };
}

function issueSlug(url: string, host: string): string | undefined {
  const match = /^https:\/\/([^/]+)\/([^/]+\/[^/]+)\/issues\/\d+\/?$/i.exec(url);
  return match?.[1]?.toLowerCase() === host ? match[2]!.toLowerCase() : undefined;
}

async function issuesOf(context: Context, urls: string[]): Promise<string[]> {
  const found = urls.flatMap((url) => {
    const repository = issueSlug(url, hostOf(context.repo));
    return repository === undefined ? [] : [{ url, repository }];
  });
  const slugs = [slug(context.repo).toLowerCase()];
  if (found.some(({ repository }) => !slugs.includes(repository))) {
    const canonical = await context.ports.repositorySlug(context.repo).catch(() => undefined);
    if (canonical !== undefined) {
      slugs.push(canonical.trim().toLowerCase());
    }
  }
  return found.filter(({ repository }) => slugs.includes(repository)).map(({ url }) => url);
}

export async function hunt(
  context: Context,
  count: number,
  memory: HuntMemory = {},
): Promise<boolean> {
  const { repo, config, base, recorder, ports } = context;
  const worktree = oneAtATime(repo.root, () => ports.huntWorktree(repo, base, config.remote));
  const commit = await worktree.then(
    (ready) => ready.commit,
    () => undefined,
  );
  const severity = context.huntSeverity();
  if (
    commit !== undefined &&
    commit === memory.emptyAt?.commit &&
    severity === memory.emptyAt.severity
  ) {
    recorder.event('hunt.skip', { reason: 'base unchanged' });
    return false;
  }
  const cli = context.claimCli();
  return recorder.step('hunt', {}, async () => {
    const { path: cwd } = await worktree;
    const severityLabels = HUNT_SEVERITIES.map((severity) => `severity:${severity}`);
    for (const label of [config.labels.ready, config.labels.hunt, ...severityLabels]) {
      if (label.length > 0) {
        await ports.ensureLabel(repo, label);
      }
    }
    const instructions = await readTextIfPresent(huntInstructionsPath(repo.root));
    const seenBase = memory.seenBase ?? (await readHuntCheckpoint(repo));
    const briefing =
      seenBase !== undefined && commit !== undefined && seenBase !== commit
        ? await baseChangesPrompt(config.diffMaxChars, cwd, seenBase, commit)
        : '';
    const prompt = huntPrompt(
      instructions,
      config.labels.ready,
      config.labels.hunt,
      count,
      repo,
      severity,
    );
    const result = await ports.runAgent(recorder, {
      name: 'hunter',
      cwd,
      prompt: await withNotes(
        context,
        briefing === '' ? prompt : `${briefing}\n\n${prompt}`,
        false,
      ),
      cli,
      model: config.models.hunter ?? config.models.default,
      timeoutMs: minutesToMs(config.agentTimeoutMinutes),
    });
    if (commit !== undefined) {
      memory.seenBase = commit;
      await writeHuntCheckpoint(repo, commit);
    }
    context.availableAgentCalls += 1;
    const urls = await issuesOf(context, parseIssues(result.text));
    for (const url of urls.length === 0 ? ['none'] : urls) {
      recorder.event('hunt.issue', { url });
    }
    memory.emptyAt = urls.length > 0 || commit === undefined ? undefined : { commit, severity };
    return urls.length > 0;
  });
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
