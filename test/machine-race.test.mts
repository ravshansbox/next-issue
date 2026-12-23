import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type TestContext, vi } from 'vitest';
import { setLabel, setMachineLabel } from '../src/shared/labels.mts';
import { applyEvent, startProgress } from '../src/worker/progress.mts';
import { lines } from '../src/shared/text.mts';
import { installGh } from './fake-gh.mts';
import { harness, ISSUE, roles, runLoop } from './harness.mts';
import { tempDir } from './temp-dir.mts';

const hosts = vi.hoisted(() => ({ name: 'bravo' }));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, hostname: () => hosts.name };
});

async function contestedIssue(t: TestContext, host: string, rival: string) {
  hosts.name = host;
  const own = `machine:${host}`;
  const foreign = `machine:${rival}`;
  const dir = await tempDir();
  const held = join(dir, 'held');
  const labels = join(dir, 'labels');
  const events = join(dir, 'events');
  const rivalFirst = join(dir, 'rival-first');
  const rivalSecond = join(dir, 'rival-second');
  await writeFile(held, 'status:todo\n');
  await writeFile(events, '');
  const known = [
    'status:todo',
    'status:in-progress',
    'status:in-review',
    'status:done',
    'status:needs-human',
    own,
    foreign,
  ];
  await writeFile(labels, `${known.join('\n')}\n`);
  const script = `#!/bin/sh
claim() {
  echo "$1" >> "${held}"
  echo "$1" >> "${events}"
}
case "$*" in
  *"/events "*) jq -Rn '[inputs | {event: "labeled", label: {name: .}, actor: {login: "tool"}}]' "${events}"; exit ;;
esac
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
    if [ "$add" = "${own}" ] && [ -f "${rivalFirst}" ]; then
      rm "${rivalFirst}"
      claim "${foreign}"
    fi
    if [ -n "$add" ]; then claim "$add"; fi
    if [ "$add" = "${own}" ] && [ -f "${rivalSecond}" ]; then
      rm "${rivalSecond}"
      claim "${foreign}"
    fi ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;
  await installGh(t, dir, script);
  const heldLabels = async () => lines(await readFile(held, 'utf8'));
  const target = await harness(t, { open: [ISSUE] });
  const { ports } = target.context;
  ports.setLabel = setLabel;
  ports.setMachineLabel = setMachineLabel;
  const viewIssue = ports.viewIssue;
  ports.viewIssue = async (repo, number) => ({
    ...(await viewIssue(repo, number)),
    labels: await heldLabels(),
  });
  return {
    target,
    own,
    foreign,
    heldLabels,
    rivalClaimsAfterCheck: () => {
      const checked = ports.viewIssue;
      let claimed = false;
      ports.viewIssue = async (repo, number) => {
        const issue = await checked(repo, number);
        if (!claimed) {
          claimed = true;
          await writeFile(held, `status:in-progress\n${foreign}\n`);
          await writeFile(events, `${foreign}\n`);
        }
        return issue;
      };
    },
    rivalClaimsBeforeWrite: () => writeFile(rivalFirst, ''),
    rivalClaimsAfterWrite: () => writeFile(rivalSecond, ''),
  };
}

function listedAsRunning(events: Record<string, unknown>[]) {
  return events.reduce(applyEvent, startProgress(false)).issues;
}

const CLAIMS = [
  ['just after this machine checked it', 'rivalClaimsAfterCheck'],
  ['after this machine checked it and before it claimed it', 'rivalClaimsBeforeWrite'],
] as const;

for (const rival of ['alpha', 'charlie']) {
  for (const [when, claim] of CLAIMS) {
    test(`a user whose second machine ${rival} claims an issue ${when} sees this machine start no agent, keep the label of ${rival} and no longer list the issue as running`, async (t) => {
      const contest = await contestedIssue(t, 'bravo', rival);
      await contest[claim]();
      const reports = await runLoop(contest.target);
      expect(roles(contest.target)).toStrictEqual([]);
      const labels = await contest.heldLabels();
      expect(labels).toContain(contest.foreign);
      expect(labels).not.toContain(contest.own);
      expect(labels).toContain('status:in-progress');
      expect(labels).not.toContain('status:needs-human');
      expect(reports.filter((report) => ['error', 'needs-human'].includes(report.outcome))).toEqual(
        [],
      );
      expect(contest.target.comments).toStrictEqual([]);
      expect(contest.target.closed).toStrictEqual([]);
      expect(listedAsRunning(contest.target.events)).toStrictEqual([]);
    });
  }

  test(`a user whose second machine ${rival} claims an issue just after this machine claimed it sees this machine finish the issue`, async (t) => {
    const contest = await contestedIssue(t, 'bravo', rival);
    await contest.rivalClaimsAfterWrite();
    await runLoop(contest.target);
    expect(roles(contest.target)).not.toStrictEqual([]);
    const labels = await contest.heldLabels();
    expect(labels).toContain(contest.own);
    expect(labels).toContain(contest.foreign);
    expect(labels).toContain('status:done');
  });
}
