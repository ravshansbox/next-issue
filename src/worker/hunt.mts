import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseCandidates, parseIssues } from './agent-reply.mts';
import { parseLastBlock } from './verdict.mts';
import { passesWithTime, selectedParticipant } from './agents.mts';
import { refuseWhenStopped, runStopped } from '../shared/children.mts';
import { type Cli, HUNT_SEVERITIES, type HuntSeverity } from '../shared/config.mts';
import { minutesToMs } from '../shared/durations.mts';
import { message } from '../shared/errors.mts';
import { succeeded } from '../shared/exec.mts';
import { readTextIfPresent } from '../shared/files.mts';
import { hostOf, slug } from '../shared/gh.mts';
import { fetchBase, git, gitWithoutHooks, type Repo, resetHard, revision } from '../shared/git.mts';
import { claimedByDefault, type Context, withNotes } from './job.mts';
import { recordCommands } from './command-records.mts';
import { oneAtATime } from '../shared/lock.mts';
import { debatePrompt, huntPrompt, judgePrompt, searchPrompt } from './prompts.mts';
import { keepTail, type Participant, participantLabel } from '../shared/text.mts';
import { baseChangesPrompt } from './base-refresh.mts';
import { hasAnswer, huntIssueBatches, savedSkipReason, waitingIssues } from './skip.mts';
import type { Issue } from '../shared/github.mts';
import { hasForeignMachineLabel } from '../shared/labels.mts';
import { isRecord } from '../shared/records.mts';
import {
  type ApprovedIssue,
  dropHuntJudgement,
  type HunterReply,
  type HuntJudgement,
  huntInstructionsPath,
  readHuntCheckpoint,
  readApproved,
  readHuntJudgement,
  readState,
  savedIssues,
  type IssueState,
  writeHuntCheckpoint,
  writeHuntJudgement,
} from '../shared/state.mts';
import { backOffMinutes, type Hunter } from './watch.mts';
import { huntPath } from '../shared/worktree.mts';

type HuntWorktree = { path: string; commit: string; created?: boolean };

type HuntMemory = {
  emptyAt?: string;
  seenBase?: string;
  setUpAt: Map<string, string>;
  searched: { inputs?: string; hunters: Set<number> };
  limits: Map<string, { step: number; until: number }>;
};

function newMemory(): HuntMemory {
  return {
    setUpAt: new Map(),
    searched: { hunters: new Set() },
    limits: new Map(),
  };
}

export async function huntWorktree(
  repo: Repo,
  base: string,
  remote: string,
  hunter = 1,
  commit?: string,
): Promise<HuntWorktree> {
  const path = huntPath(repo, hunter);
  const target = commit ?? (await fetchBase(repo.root, base, remote));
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

async function obtainHuntWorktree(
  context: Context,
  memory: HuntMemory,
  hunter?: number,
  commit?: string,
): Promise<HuntWorktree> {
  const { repo, config, base, ports } = context;
  const ready = await oneAtATime(repo.root, () =>
    ports.huntWorktree(repo, base, config.remote, hunter, commit),
  );
  if (ready.created) {
    memory.setUpAt.delete(ready.path);
  }
  return ready;
}

async function ensureHuntSetUp(
  context: Context,
  memory: HuntMemory,
  { path, commit }: HuntWorktree,
): Promise<void> {
  if (memory.setUpAt.get(path) !== commit) {
    memory.setUpAt.delete(path);
    await setUpHunt(context, path, commit);
    memory.setUpAt.set(path, commit);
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

function parseApprovedIssues(text: string): ApprovedIssue[] | undefined {
  return parseLastBlock(text, (value) =>
    isRecord(value) ? readApproved(value.issues) : undefined,
  );
}

export async function hunt(
  context: Context,
  count: number,
  memory: HuntMemory = newMemory(),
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
  const models = [config.models.hunter ?? config.models.default].flat();
  const instructionsRead = readTextIfPresent(huntInstructionsPath(repo.root));
  const inputs = await instructionsRead.then(
    (instructions) =>
      JSON.stringify([commit, severity, instructions, cli, models.length > 1 ? models : models[0]]),
    () => undefined,
  );
  if (models.length > 1 && commit !== undefined && inputs !== undefined) {
    const first = await worktree;
    return panelHunt({
      context,
      count,
      memory,
      first,
      severity,
      cli,
      cliDefaulted,
      hunters: models.slice(0, -1) as string[],
      judge: models.at(-1)!,
      instructions: await instructionsRead,
      inputs,
    });
  }
  if (models.length === 1) {
    await dropHuntJudgement(repo);
  }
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
    const hunter = selectedParticipant(cli, models[0]);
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
      model: models[0],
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

type PanelHunt = {
  context: Context;
  count: number;
  memory: HuntMemory;
  first: HuntWorktree;
  severity: HuntSeverity;
  cli: Cli;
  cliDefaulted: boolean;
  hunters: string[];
  judge: string;
  instructions: string | undefined;
  inputs: string;
};

type Hunting = { hunter: number; model: string };

type AgentAnswer = { text: string; model?: string; thinking?: string };
type HunterAnswer = { hunter: number } & AgentAnswer;

function limited(memory: HuntMemory, model: string): boolean {
  return (memory.limits.get(model)?.until ?? 0) > Date.now();
}

async function panelHunt(panel: PanelHunt): Promise<boolean> {
  const { context, memory, inputs, hunters, judge } = panel;
  const { repo, recorder } = context;
  const kept = await readHuntJudgement(repo).catch(async (error: unknown) => {
    recorder.event('hunt.judgement.invalid', { error: message(error) });
    await dropHuntJudgement(repo);
    return undefined;
  });
  const pending = kept?.inputs === inputs ? kept : undefined;
  if (kept !== undefined && pending === undefined) {
    await dropHuntJudgement(repo);
  }
  if (pending?.limit !== undefined && !memory.limits.has(judge)) {
    memory.limits.set(judge, pending.limit);
  }
  if (memory.searched.inputs !== inputs) {
    memory.searched = { inputs, hunters: new Set() };
  }
  const unsearched = hunters
    .map((model, index) => ({ model, hunter: index + 1 }))
    .filter(({ hunter }) => !memory.searched.hunters.has(hunter));
  const eligible = unsearched.filter(({ model }) => !limited(memory, model));
  const judgeWaits = pending?.approved === undefined && limited(memory, judge);
  if (pending === undefined ? eligible.length === 0 : judgeWaits) {
    const waiting = pending !== undefined || unsearched.length > 0;
    recorder.event('hunt.skip', {
      reason: waiting ? 'rate limit' : 'base unchanged',
    });
    return false;
  }
  return recorder.step('hunt', {}, async () => {
    const judgement = pending ?? (await searchAndDebate(panel, eligible));
    if (judgement === undefined) {
      return false;
    }
    if (judgement.approved !== undefined) {
      return fileApproved(panel, judgement, judgement.approved);
    }
    if (limited(memory, judge)) {
      await holdJudgement(panel, judgement);
      return false;
    }
    return judgeFindings(panel, judgement);
  });
}

function throwFirstFailure(outcomes: Array<PromiseSettledResult<unknown>>): void {
  const failed = outcomes.find((outcome) => outcome.status === 'rejected');
  if (failed !== undefined) {
    throw failed.reason;
  }
}

async function askAgent(
  panel: PanelHunt,
  name: 'hunter' | 'judge',
  model: string,
  cwd: string,
  prompt: string,
): Promise<AgentAnswer | undefined> {
  const { context, memory, cli, cliDefaulted } = panel;
  const { config, recorder, ports } = context;
  try {
    const result = await ports.runAgent(recorder, {
      name,
      cwd,
      prompt: await withNotes(context, prompt, false),
      cli,
      cliDefaulted,
      model,
      timeoutMs: minutesToMs(config.agentTimeoutMinutes),
    });
    memory.limits.delete(model);
    context.availableAgentCalls += 1;
    return { text: result.text, model: result.model, thinking: result.thinking };
  } catch (error) {
    if (!passesWithTime(error)) {
      throw error;
    }
    const step = memory.limits.get(model)?.step ?? 0;
    const until = error.resetsAt ?? Date.now() + minutesToMs(backOffMinutes(step));
    memory.limits.set(model, { step: step + 1, until });
    recorder.event('hunt.limited', {
      model,
      until: new Date(until).toISOString(),
    });
    return undefined;
  }
}

async function askHunters(
  panel: PanelHunt,
  calls: Array<Hunting & { cwd: string; prompt: string }>,
): Promise<HunterAnswer[]> {
  const outcomes = await Promise.allSettled(
    calls.map(async ({ hunter, model, cwd, prompt }) => {
      const answer = await askAgent(panel, 'hunter', model, cwd, prompt);
      return answer === undefined ? undefined : { hunter, ...answer };
    }),
  );
  throwFirstFailure(outcomes);
  return outcomes.flatMap((outcome) =>
    outcome.status === 'fulfilled' && outcome.value !== undefined ? [outcome.value] : [],
  );
}

async function searchAndDebate(
  panel: PanelHunt,
  eligible: Hunting[],
): Promise<HuntJudgement | undefined> {
  const { context, count, memory, first, severity, instructions, inputs } = panel;
  const worktrees: Array<Hunting & { worktree: HuntWorktree }> = [];
  for (const entry of eligible) {
    worktrees.push({
      ...entry,
      worktree:
        entry.hunter === 1
          ? first
          : await obtainHuntWorktree(context, memory, entry.hunter, first.commit),
    });
  }
  throwFirstFailure(
    await Promise.allSettled(
      worktrees.map(({ worktree }) => ensureHuntSetUp(context, memory, worktree)),
    ),
  );
  await ensureHuntLabels(context);
  const prompt = searchPrompt(instructions, count, severity);
  const searches = await Promise.all(
    worktrees.map(async ({ hunter, model, worktree }) => ({
      hunter,
      model,
      cwd: worktree.path,
      prompt: await briefed(context, memory, worktree.path, first.commit, prompt),
    })),
  );
  const answers = await askHunters(panel, searches);
  if (answers.length === 0) {
    return undefined;
  }
  const findings: HunterReply[] = answers.map(({ hunter, text, model, thinking }) => ({
    hunter,
    text,
    model,
    thinking,
  }));
  await markSeen(context, memory, first.commit);
  const empty = findings.filter(({ text }) => parseCandidates(text).length === 0);
  for (const { hunter } of empty) {
    memory.searched.hunters.add(hunter);
  }
  if (empty.length === findings.length) {
    context.recorder.event('hunt.issue', { url: 'none' });
    return undefined;
  }
  const participating = searches.filter(({ hunter }) =>
    findings.some((finding) => finding.hunter === hunter),
  );
  const debated =
    participating.length < 2
      ? []
      : await askHunters(
          panel,
          participating.map((call) => ({
            ...call,
            prompt: debatePrompt(call.hunter, findings),
          })),
        );
  const debate: HunterReply[] = debated.map(({ hunter, text }) => ({ hunter, text }));
  const judgement = { inputs, findings, arguments: debate };
  await writeHuntJudgement(context.repo, judgement);
  return judgement;
}

function huntAttribution(judgement: HuntJudgement): string {
  const seen = new Set<number>();
  const lines: string[] = [];
  for (const finding of [...judgement.findings].sort((left, right) => left.hunter - right.hunter)) {
    if (seen.has(finding.hunter)) {
      continue;
    }
    seen.add(finding.hunter);
    lines.push(`Hunter ${finding.hunter} · ${participantLabel(finding)}`);
  }
  if (judgement.judge !== undefined) {
    lines.push(`Judge · ${participantLabel(judgement.judge)}`);
  }
  return lines.join('\n');
}

function withHunterAttribution(body: string, participant: Participant): string {
  const line = `Hunter · ${participantLabel(participant)}`;
  const existing = /^Hunter · .*$/m;
  if (existing.test(body)) {
    return body.replace(existing, line);
  }
  const kept = body.trimEnd();
  return kept === '' ? line : `${kept}\n\n${line}`;
}

function withHuntAttribution(body: string, judgement: HuntJudgement): string {
  const block = huntAttribution(judgement);
  if (block === '') {
    return body;
  }
  const kept = body.trimEnd();
  return kept === '' ? block : `${kept}\n\n${block}`;
}

async function holdJudgement(panel: PanelHunt, judgement: HuntJudgement): Promise<void> {
  const limit = panel.memory.limits.get(panel.judge);
  await writeHuntJudgement(panel.context.repo, { ...judgement, limit });
}

async function judgeFindings(panel: PanelHunt, judgement: HuntJudgement): Promise<boolean> {
  const { context, count, memory, first, severity, instructions, judge } = panel;
  const { repo, recorder, ports } = context;
  await ensureHuntSetUp(context, memory, first);
  await ports.discardChanges(first.path, first.commit, undefined, {
    discardSubmoduleEdits: true,
    detach: true,
  });
  const prompt = judgePrompt(instructions, count, repo, severity, judgement);
  const answer = await askAgent(panel, 'judge', judge, first.path, prompt);
  if (answer === undefined) {
    await holdJudgement(panel, judgement);
    return false;
  }
  const reply = parseApprovedIssues(answer.text);
  if (reply === undefined) {
    throw new Error('the judge reply holds no list of approved issues');
  }
  const threshold = HUNT_SEVERITIES.indexOf(severity);
  const approved = reply
    .filter((issue) => HUNT_SEVERITIES.indexOf(issue.severity) <= threshold)
    .slice(0, count);
  if (approved.length === 0) {
    await dropHuntJudgement(repo);
    for (const { hunter } of judgement.findings) {
      memory.searched.hunters.add(hunter);
    }
    recorder.event('hunt.issue', { url: 'none' });
    return false;
  }
  const judged = {
    ...judgement,
    limit: undefined,
    judge: { model: answer.model, thinking: answer.thinking },
  };
  const attributed = approved.map((issue) => ({
    ...issue,
    body: withHuntAttribution(issue.body, judged),
  }));
  const decided = { ...judged, approved: attributed };
  await writeHuntJudgement(repo, decided);
  return fileApproved(panel, decided, attributed);
}

async function fileApproved(
  panel: PanelHunt,
  judgement: HuntJudgement,
  approved: ApprovedIssue[],
): Promise<boolean> {
  const { context, count } = panel;
  const { repo, config, recorder, ports } = context;
  await ensureHuntLabels(context);
  for (const issue of approved.slice(0, count)) {
    const found = issue.filing ? await ports.findIssue(repo, issue.title, issue.body) : undefined;
    issue.filing = true;
    await writeHuntJudgement(repo, { ...judgement, approved });
    const labels = [config.labels.ready, config.labels.hunt, `severity:${issue.severity}`];
    const filed =
      found ??
      (await ports.createIssue(repo, issue.title, issue.body, {
        labels: labels.filter((label) => label !== ''),
      }));
    await ports.setIssueStatus(repo, filed.number, 'Todo').catch(() => undefined);
    recorder.event('hunt.issue', { url: filed.url });
    approved.shift();
  }
  if (approved.length === 0) {
    await dropHuntJudgement(repo);
  } else {
    await writeHuntJudgement(repo, { ...judgement, approved });
  }
  return true;
}

export function hunter(context: Context): Hunter & { busy: () => boolean } {
  const { repo, recorder, ports } = context;
  let hunting = false;
  const memory = newMemory();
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
