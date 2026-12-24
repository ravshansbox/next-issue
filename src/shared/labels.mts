import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { asError, parseJson } from './errors.mts';
import { gh, ghApi, ghOnce, type Named, names, repoArg, viewJson } from './gh.mts';
import type { Repo } from './git.mts';
import { lines } from './text.mts';

const KNOWN_LABELS = new Map<string, Set<string>>();
export const NO_FAILING_TEST_LABEL = 'no-failing-test';
const MACHINE_PREFIX = 'machine:';
const LABEL_LIMIT = 50;

async function labelsOf(repo: Repo, issue: number): Promise<string[]> {
  const parsed = await viewJson<{ labels: Named[] }>(repo, issue, 'labels');
  return names(parsed.labels);
}

export function staleLabels(add: string, remove: string[], current: string[]): string[] {
  return current.filter(
    (label) => hasLabel(remove, label) && label.toLowerCase() !== add.toLowerCase(),
  );
}

export function hasLabel(labels: string[], name: string): boolean {
  return labels.some((label) => label.toLowerCase() === name.toLowerCase());
}

export async function setLabel(
  repo: Repo,
  issue: number,
  add: string,
  remove: string[],
): Promise<void> {
  await createUnknownLabel(repo, add);
  const current = await labelsOf(repo, issue);
  const edit = ['issue', 'edit', String(issue)];
  const args = [...edit, '--add-label', add];
  try {
    await gh(repo, args);
  } catch (error) {
    await retryWithLabel(repo, args, add, error);
  }
  const stale = staleLabels(add, remove, current);
  if (stale.length > 0) {
    await gh(repo, [...edit, ...stale.flatMap((name) => ['--remove-label', name])]);
  }
}

export async function removeLabels(repo: Repo, issue: number, remove: string[]): Promise<void> {
  const stale = (await labelsOf(repo, issue)).filter((label) => hasLabel(remove, label));
  if (stale.length > 0) {
    const flags = stale.flatMap((name) => ['--remove-label', name]);
    await gh(repo, ['issue', 'edit', String(issue), ...flags]);
  }
}

export async function labelEvents(repo: Repo, issue: number): Promise<[string, string | null][]> {
  const raw = await ghApi(
    repo,
    `issues/${issue}/events`,
    '.[] | select(.event == "labeled") | [.label.name, .actor.login] | @json',
    { paginate: true },
  );
  return lines(raw).map(
    (line) =>
      parseJson(
        line,
        () => `gh gave a label event of #${issue} that is not valid JSON: ${line}`,
      ) as [string, string | null],
  );
}

async function addedBefore(
  repo: Repo,
  issue: number,
  rivals: string[],
  held: string,
): Promise<boolean> {
  const added = (await labelEvents(repo, issue)).map(([name]) => name.toLowerCase());
  const mine = added.lastIndexOf(held.toLowerCase());
  return rivals.some((rival) => added.lastIndexOf(rival) < mine);
}

export function machineLabel(host: string): string {
  const name = host.toLowerCase();
  const label = `${MACHINE_PREFIX}${name}`;
  if (label.length <= LABEL_LIMIT) {
    return label;
  }
  const suffix = `-${createHash('sha256').update(name).digest('hex').slice(0, 8)}`;
  return `${label.slice(0, LABEL_LIMIT - suffix.length)}${suffix}`;
}

export function hasForeignMachineLabel(labels: string[], claimed?: string): boolean {
  return foreignMachineLabels(labels, claimed).length > 0;
}

function foreignMachineLabels(labels: string[], claimed?: string): string[] {
  const own = new Set([machineLabel(hostname())]);
  if (claimed !== undefined) {
    own.add(claimed.toLowerCase());
  }
  return labels
    .map((label) => label.toLowerCase())
    .filter((name) => name.startsWith(MACHINE_PREFIX) && !own.has(name));
}

export async function setMachineLabel(
  repo: Repo,
  issue: number,
  claimed?: string,
): Promise<boolean> {
  const own = machineLabel(hostname());
  if (hasForeignMachineLabel(await labelsOf(repo, issue), claimed)) {
    return false;
  }
  await setLabel(repo, issue, own, []);
  const current = await labelsOf(repo, issue);
  const rivals = foreignMachineLabels(current, claimed);
  const held = claimed !== undefined && hasLabel(current, claimed) ? claimed : own;
  if (rivals.length > 0 && (await addedBefore(repo, issue, rivals, held))) {
    await removeLabels(repo, issue, [own]);
    return false;
  }
  if (claimed !== undefined && claimed.toLowerCase() !== own) {
    await removeLabels(repo, issue, [claimed]);
  }
  return true;
}

export async function ensureLabel(repo: Repo, label: string): Promise<void> {
  KNOWN_LABELS.delete(repoArg(repo));
  const created = await createUnknownLabel(repo, label);
  if (created instanceof Error) {
    KNOWN_LABELS.delete(repoArg(repo));
    if (!(await knownLabels(repo)).has(label.toLowerCase())) {
      throw created;
    }
  }
}

async function retryWithLabel(
  repo: Repo,
  args: string[],
  label: string,
  error: unknown,
): Promise<void> {
  KNOWN_LABELS.delete(repoArg(repo));
  const created = await createUnknownLabel(repo, label);
  if (created === 'known') {
    throw error;
  }
  if (created instanceof Error) {
    throw created;
  }
  await gh(repo, args);
}

async function knownLabels(repo: Repo): Promise<Set<string>> {
  const repoSlug = repoArg(repo);
  const cached = KNOWN_LABELS.get(repoSlug);
  if (cached !== undefined) {
    return cached;
  }
  const listed = await ghApi(repo, 'labels?per_page=100', '.[].name', { paginate: true });
  const known = new Set(lines(listed).map((name) => name.toLowerCase()));
  KNOWN_LABELS.set(repoSlug, known);
  return known;
}

async function createUnknownLabel(repo: Repo, label: string): Promise<'known' | 'created' | Error> {
  const known = await knownLabels(repo);
  if (known.has(label.toLowerCase())) {
    return 'known';
  }
  try {
    await ghOnce(repo, ['label', 'create', label]);
  } catch (error) {
    return asError(error);
  }
  known.add(label.toLowerCase());
  return 'created';
}
