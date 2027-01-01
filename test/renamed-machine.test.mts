import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { setLabel, setMachineLabel } from '../src/shared/labels.mts';
import { lines } from '../src/shared/text.mts';
import { hunter } from '../src/worker/hunt.mts';
import { installGh } from './fake-gh.mts';
import { APPROVE, harness, ISSUE, roles, runLoop } from './harness.mts';
import { tempDir } from './temp-dir.mts';

const hosts = vi.hoisted(() => ({ name: 'old-host' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, hostname: () => hosts.name };
});

const OLD_LABEL = 'machine:old-host';
const NEW_LABEL = 'machine:new-host';
const FOREIGN_LABEL = 'machine:third-host';
const OTHER = { ...ISSUE, number: 8, labels: ['status:todo'] };

async function claimUnderOldHost(t: Parameters<typeof harness>[0]) {
  hosts.name = 'old-host';
  const first = await harness(t, { stopNowDuring: 'qa' });
  expect((await first.run()).outcome).toBe('stopped');
  const saved = await first.state();
  expect(saved).not.toBe(undefined);
  return { root: first.context.repo.root, saved: saved! };
}

async function haltOnChecksError(t: Parameters<typeof harness>[0]) {
  hosts.name = 'old-host';
  const first = await harness(t, { verdicts: [APPROVE, APPROVE] });
  first.context.ports.waitForCiChecks = async () => {
    throw new Error('gh: API rate limit exceeded');
  };
  expect((await first.run()).reason).toBe('checks error');
  const saved = await first.state();
  expect(saved?.halted).toBe(true);
  expect(saved?.landed?.length).toBe(1);
  return { root: first.context.repo.root, saved: saved! };
}

async function fakeLabelGh(t: Parameters<typeof harness>[0]): Promise<{
  dir: string;
  held: string;
}> {
  const dir = await tempDir();
  const held = join(dir, 'held');
  const labels = join(dir, 'labels');
  await writeFile(held, `status:todo\n${OLD_LABEL}\n`);
  await writeFile(
    labels,
    [
      'status:todo',
      'status:in-progress',
      'status:in-review',
      'status:done',
      'status:needs-human',
      'status:blocked',
      OLD_LABEL,
      NEW_LABEL,
    ].join('\n') + '\n',
  );
  const script = `#!/bin/sh
case "$1 $2" in
  "api --hostname") jq -Rn '[inputs | {name: .}]' "${labels}" ;;
  "label create") echo "$3" >> "${labels}" ;;
  "issue view") jq -Rn '{labels: [inputs | {name: .}]}' "${held}" ;;
  "issue edit")
    shift 3
    add=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --remove-label) grep -vx -- "$2" "${held}" > "${held}.new"; mv "${held}.new" "${held}" ;;
        --add-label) add="$2" ;;
      esac
      shift 2
    done
    if [ -n "$add" ]; then echo "$add" >> "${held}"; fi ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;
  await installGh(t, dir, script);
  return { dir, held };
}

test('a user whose machine is renamed sees the worker resume the saved issue and replace the old machine label with the new one', async (t) => {
  const { root, saved } = await claimUnderOldHost(t);
  const { held } = await fakeLabelGh(t);
  hosts.name = 'new-host';
  const issue = { ...ISSUE, labels: ['status:todo', OLD_LABEL] };
  const target = await harness(t, { root, saved, issue, open: [issue] });
  target.context.ports.setLabel = setLabel;
  target.context.ports.setMachineLabel = setMachineLabel;
  const reports = await runLoop(target);
  expect(reports.map((report) => report.outcome)).toStrictEqual(['done']);
  const labels = lines(await readFile(held, 'utf8'));
  expect(labels).toContain(NEW_LABEL);
  expect(labels).not.toContain(OLD_LABEL);
});

test('a user whose machine is renamed sees the hunter count a saved issue that still carries the old machine label', async (t) => {
  const { root } = await claimUnderOldHost(t);
  hosts.name = 'new-host';
  const issue = { ...ISSUE, labels: ['status:in-progress', OLD_LABEL] };
  const target = await harness(t, {
    root,
    issue,
    open: [issue],
    config: { huntCap: 1 },
  });
  const ready = await hunter(target.context).ready(new Set(), new Set());
  expect(ready.map((entry) => entry.number)).toStrictEqual([ISSUE.number]);
});

test('a user whose machine is renamed sees a halted landing resume, check the base and stop blocking other landings', async (t) => {
  const { root, saved } = await haltOnChecksError(t);
  hosts.name = 'new-host';
  const issue = { ...ISSUE, labels: [OLD_LABEL] };
  const target = await harness(t, { root, issue, open: [issue], baseMoved: true });
  const reports = await runLoop(target);
  expect(reports.map((report) => report.outcome)).toStrictEqual(['done']);
  expect(target.baseWaits).toContain(saved.landed![0]);
  const other = await harness(t, { root, issue: OTHER });
  expect((await other.run()).outcome).toBe('done');
  expect(other.landed.length).toBe(1);
});

test('a writer who links an open blocker after the machine is renamed sees the halted issue released and another issue land', async (t) => {
  const { root, saved } = await haltOnChecksError(t);
  hosts.name = 'new-host';
  const issue = { ...ISSUE, labels: [OLD_LABEL] };
  const target = await harness(t, {
    root,
    issue,
    open: [issue],
    blockers: ['#99'],
    blockLinkers: ['maintainer'],
  });
  const reports = await runLoop(target);
  expect(reports.map((report) => report.outcome)).toStrictEqual(['skipped']);
  expect(target.events.some((record) => record.kind === 'land.released')).toBe(true);
  const state = await target.state();
  expect(state?.halted).toBe(undefined);
  expect(state?.landed).toStrictEqual(saved.landed);
  const other = await harness(t, { root, issue: OTHER });
  expect((await other.run()).outcome).toBe('done');
  expect(other.landed.length).toBe(1);
});

test('the worker still silently skips an issue labelled for another machine when saved state on this machine was claimed under a different label', async (t) => {
  const { root, saved } = await claimUnderOldHost(t);
  hosts.name = 'new-host';
  const issue = { ...ISSUE, labels: ['status:todo', FOREIGN_LABEL] };
  const target = await harness(t, { root, saved, issue, open: [issue] });
  expect(await runLoop(target)).toStrictEqual([]);
  expect(target.labels).toStrictEqual([]);
  expect(target.machines).toStrictEqual([]);
  expect(roles(target)).toStrictEqual([]);
  expect(target.events.filter((record) => record.issue === ISSUE.number)).toStrictEqual([]);
});
