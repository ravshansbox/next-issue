import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type TestContext } from 'vitest';
import { parseRemote, revision } from '../src/shared/git.mts';
import { hunt, hunter, huntWorktree } from '../src/worker/hunt.mts';
import { ISSUE_SECTIONS } from '../src/worker/issue-format.mts';
import { ensureLabel } from '../src/shared/labels.mts';
import { clones, commit, git } from './clones.mts';
import { installGh } from './fake-gh.mts';
import { type Harness, harness, ISSUE, type Plan, roles, runLoop } from './harness.mts';
import { tempDir } from './temp-dir.mts';

function assertToldToReproduce(prompt: string): void {
  expect(prompt).toMatch(
    /Before you file a bug, write a test that reproduces it, run that test and see it fail\. File nothing that you cannot reproduce with a failing test\./,
  );
  expect(prompt).toMatch(
    /In `## Context and findings`, give the path and the code of the test that reproduces the bug, and the failure output you saw\. In `## Acceptance criteria`, require that this test fails before the fix and passes after it\./,
  );
}

test('a user who hunts with .next-issue/hunt.md sees the hunter follow it under Instructions in the hunt worktree, told to reproduce each bug with a failing test', async (t) => {
  const target = await harness(t);
  await mkdir(join(target.context.repo.root, '.next-issue'), { recursive: true });
  await writeFile(
    join(target.context.repo.root, '.next-issue', 'hunt.md'),
    'Look only at the parser.\n',
  );
  await hunt(target.context, 1);
  expect(target.hunts).toStrictEqual(['main']);
  const prompt = target.prompts[0]!.prompt;
  expect(prompt).toMatch(/## Instructions\nLook only at the parser\./);
  expect(prompt).not.toMatch(/File only a finding that a user hits in normal use\./);
  assertToldToReproduce(prompt);
});

const SEVERITY_LINE =
  /Start the `## Problem` section with a `Severity: high`, `Severity: medium` or `Severity: low` line\./;

const SEVERITY_LABEL =
  /Add the one `severity:high`, `severity:medium` or `severity:low` label that matches the `Severity:` line of the issue, such as `--label "severity:high"`\./;

test('a user who hunts with no .next-issue/hunt.md sees the hunter told to file bugs of normal use and to simplify code that an earlier fix added', async (t) => {
  const target = await harness(t);
  await hunt(target.context, 1);
  const prompt = target.prompts[0]!.prompt;
  expect(prompt).toMatch(/File only a finding that a user hits in normal use\./);
  expect(prompt).toMatch(/Start with a task a user performs through a supported interface/);
  expect(prompt).toMatch(/Skip failures that require a test to force an internal state/);
  expect(prompt).toMatch(/If you cannot show a realistic path to user impact, file nothing/);
  expect(prompt).toMatch(
    /Leave out a finding that needs an unusual mix of signals, timings, stops or failures\./,
  );
  expect(prompt).toMatch(/propose to remove or simplify that code instead of adding another guard/);
});

function assertToldToAssessSeverity(prompt: string): void {
  expect(prompt).toMatch(
    /Before you apply the threshold, assess the likely exposure, the user impact and the available workarounds\./,
  );
  expect(prompt).toMatch(
    /A rare configuration or a cosmetic wrong result alone does not make a finding high\./,
  );
  expect(prompt).toMatch(/Losing work in normal use is high\./);
  expect(prompt).toMatch(
    /Skip a finding below the threshold\. Do not raise its severity to file it\./,
  );
}

test('a user who hunts with no .next-issue/hunt.md sees the hunter told to back each finding with a supported workflow and a violated expectation, and to check related paths before filing separate reports', async (t) => {
  const target = await harness(t);
  await hunt(target.context, 1);
  const prompt = target.prompts[0]!.prompt;
  expect(prompt).toMatch(
    /Explain why a supported workflow would encounter the failure and what established expectation it violates\./,
  );
  expect(prompt).toMatch(/Skip a proposed enhancement that has no such evidence\./);
  expect(prompt).toMatch(
    /Before you file separate reports for symptoms, check related paths for the same cause\./,
  );
  assertToldToReproduce(prompt);
  expect(prompt).toMatch(
    /Before you file an issue, search the open and closed issues for a duplicate/,
  );
});

test('a user who hunts with no .next-issue/hunt.md sees the hunter told to assess exposure, impact and workarounds and to skip findings below the threshold', async (t) => {
  const target = await harness(t);
  await hunt(target.context, 1);
  assertToldToAssessSeverity(target.prompts[0]!.prompt);
});

test('a user who hunts with .next-issue/hunt.md sees the hunter still told to assess exposure, impact and workarounds and to skip findings below the threshold', async (t) => {
  const target = await harness(t);
  await mkdir(join(target.context.repo.root, '.next-issue'), { recursive: true });
  await writeFile(
    join(target.context.repo.root, '.next-issue', 'hunt.md'),
    'Look only at the parser.\n',
  );
  await hunt(target.context, 1);
  const prompt = target.prompts[0]!.prompt;
  expect(prompt).toMatch(/## Instructions\nLook only at the parser\./);
  assertToldToAssessSeverity(prompt);
  expect(prompt).toMatch(/File only high and medium findings, not low ones\./);
});

test('a user who hunts with no huntSeverity sees the hunter told to start each issue with a Severity line and file medium and high findings, not low ones', async (t) => {
  const target = await harness(t);
  await hunt(target.context, 1);
  const prompt = target.prompts[0]!.prompt;
  expect(prompt).toMatch(SEVERITY_LINE);
  expect(prompt).toMatch(SEVERITY_LABEL);
  expect(prompt).toMatch(/A finding is high when /);
  expect(prompt).toMatch(/A finding is medium when /);
  expect(prompt).toMatch(/A finding is low when /);
  expect(prompt).toMatch(/File only high and medium findings, not low ones\./);
});

test('a user who sets huntSeverity to high sees the hunter told to file only high findings', async (t) => {
  const target = await harness(t, { config: { huntSeverity: 'high' } });
  await hunt(target.context, 1);
  expect(target.prompts[0]!.prompt).toMatch(/File only high findings\./);
});

test('a user who sets huntSeverity to low sees the hunter told to file high, medium and low findings', async (t) => {
  const target = await harness(t, { config: { huntSeverity: 'low' } });
  await hunt(target.context, 1);
  expect(target.prompts[0]!.prompt).toMatch(/File high, medium and low findings\./);
});

test('a user whose run hunts at high while huntSeverity is low sees the hunter told to file only high findings', async (t) => {
  const target = await harness(t, { config: { huntSeverity: 'low' } });
  target.context.huntSeverity = () => 'high';
  await hunt(target.context, 1);
  expect(target.prompts[0]!.prompt).toMatch(/File only high findings\./);
});

test('a user who hunts with .next-issue/hunt.md and huntSeverity high sees the hunter still told the Severity line and label rules and to file only high findings', async (t) => {
  const target = await harness(t, { config: { huntSeverity: 'high' } });
  await mkdir(join(target.context.repo.root, '.next-issue'), { recursive: true });
  await writeFile(
    join(target.context.repo.root, '.next-issue', 'hunt.md'),
    'Look only at the parser.\n',
  );
  await hunt(target.context, 1);
  const prompt = target.prompts[0]!.prompt;
  expect(prompt).toMatch(/## Instructions\nLook only at the parser\./);
  expect(prompt).toMatch(SEVERITY_LINE);
  expect(prompt).toMatch(SEVERITY_LABEL);
  expect(prompt).toMatch(/File only high findings\./);
});

test('a user who hunts with one free place sees the hunter told to file at most one issue with the ready and source labels, in the issue format after a search for duplicates, with each bug reproduced by a failing test and no commit or push', async (t) => {
  const target = await harness(t);
  await hunt(target.context, 1);
  const prompt = target.prompts[0]!.prompt;
  expect(prompt).toMatch(/File up to 1 issue,/);
  expect(prompt).toMatch(/most serious findings first/);
  expect(prompt).toMatch(/File nothing when you find no real problem/);
  expect(prompt).toMatch(
    /gh issue create --repo github\.com\/acme\/tool --label "status:todo" --label "source:hunt" --title/,
  );
  expect(prompt).toMatch(/duplicate/);
  assertToldToReproduce(prompt);
  expect(prompt).toMatch(/Do not commit or push\./);
  for (const section of ISSUE_SECTIONS) {
    expect(prompt).toMatch(new RegExp(`## ${section}`));
  }
});

test('a user who hunts sees the hunter told to write the approach it chose under Decisions, or leave it empty', async (t) => {
  const target = await harness(t);
  await hunt(target.context, 1);
  expect(target.prompts[0]!.prompt).toMatch(
    /Write the approach you chose in the Decisions section, or leave it empty when no choice is needed\./,
  );
});

test('a user who hunts in a repository without the ready label sees the harness create the ready, source and severity labels before the hunter runs', async (t) => {
  const target = await harness(t);
  const order: string[] = [];
  const ports = target.context.ports;
  const runAgent = ports.runAgent;
  ports.ensureLabel = async (_repo, label) => {
    order.push(`ensure ${label}`);
  };
  ports.runAgent = async (recorder, request) => {
    order.push('hunter');
    return runAgent(recorder, request);
  };
  await hunt(target.context, 1);
  expect(order).toStrictEqual([
    'ensure status:todo',
    'ensure source:hunt',
    'ensure severity:high',
    'ensure severity:medium',
    'ensure severity:low',
    'hunter',
  ]);
});

test('a user whose hunter files an issue sees the watch claim it with no person adding a label', async (t) => {
  const filed = { ...ISSUE, number: 9, labels: ['status:todo', 'source:hunt'] };
  const target = await harness(t, {
    open: [filed],
    hunterText: 'Filed.\nissue: https://github.com/acme/tool/issues/9',
  });
  expect(await hunt(target.context, 1)).toBe(true);
  expect(target.prompts[0]!.prompt).toMatch(/--label "status:todo" --label "source:hunt" --title/);
  const reports = await runLoop(target);
  expect(reports.map((report) => [report.issue, report.outcome])).toStrictEqual([[9, 'done']]);
});

test('a user who hunts sees the hunter count only ready issues towards huntCap, not hunted issues without the ready label', async (t) => {
  const open = [
    { ...ISSUE, number: 7 },
    { ...ISSUE, number: 9, labels: ['source:hunt'] },
    { ...ISSUE, number: 10, labels: ['status:todo', 'source:hunt'] },
  ];
  const target = await harness(t, { open, config: { huntCap: 3 } });
  expect(
    (await hunter(target.context).ready(new Set(), new Set())).map((issue) => issue.number),
  ).toStrictEqual([7, 10]);
});

test('a user whose labels.hunt holds a double quote and a dollar sees the hunter told to pass them to gh unchanged', async (t) => {
  const defaults = await harness(t);
  const target = await harness(t, {
    config: { labels: { ...defaults.context.config.labels, hunt: 'say "hi" $HOME' } },
  });
  await hunt(target.context, 1);
  expect(target.prompts[0]!.prompt.includes('--label "say \\"hi\\" \\$HOME"')).toBeTruthy();
});

test('a user who sets an empty labels.ready sees the hunter add only the source label, and the harness create that label and the severity labels', async (t) => {
  const defaults = await harness(t);
  const target = await harness(t, {
    config: { labels: { ...defaults.context.config.labels, ready: '' } },
  });
  const ensured: string[] = [];
  target.context.ports.ensureLabel = async (_repo, label) => {
    ensured.push(label);
  };
  await hunt(target.context, 1);
  expect(ensured).toStrictEqual([
    'source:hunt',
    'severity:high',
    'severity:medium',
    'severity:low',
  ]);
  expect(target.prompts[0]!.prompt).toMatch(
    /gh issue create --repo github\.com\/acme\/tool --label "source:hunt" --title/,
  );
});

test('a user who hunts with three free places sees the hunter told to file up to three issues, the most serious first', async (t) => {
  const target = await harness(t);
  await hunt(target.context, 3);
  const prompt = target.prompts[0]!.prompt;
  expect(prompt).toMatch(/File up to 3 issues, your most serious findings first\./);
  expect(prompt).toMatch(/one line in the form `issue: <url>` for each issue you filed/);
});

test('a user whose hunt files several issues sees a hunt.issue event for each in the run log', async (t) => {
  const target = await harness(t, {
    hunterText:
      'Found two.\nissue: https://github.com/acme/tool/issues/9\nissue: https://github.com/acme/tool/issues/10',
  });
  expect(await hunt(target.context, 2)).toBe(true);
  const urls = target.events
    .filter((record) => record.kind === 'hunt.issue')
    .map((record) => record.url);
  expect(urls).toStrictEqual([
    'https://github.com/acme/tool/issues/9',
    'https://github.com/acme/tool/issues/10',
  ]);
});

test('a user whose hunter wraps the issue: line in backticks sees a hunt.issue event with the url in the run log', async (t) => {
  const target = await harness(t, {
    hunterText: 'Filed.\n`issue: https://github.com/acme/tool/issues/9`',
  });
  expect(await hunt(target.context, 1)).toBe(true);
  const urls = target.events
    .filter((record) => record.kind === 'hunt.issue')
    .map((record) => record.url);
  expect(urls).toStrictEqual(['https://github.com/acme/tool/issues/9']);
});

test('a user whose hunter wraps issue: none in backticks sees one hunt.issue event with none in the run log', async (t) => {
  const target = await harness(t, { hunterText: 'Nothing found.\n`issue: none`' });
  expect(await hunt(target.context, 1)).toBe(false);
  const urls = target.events
    .filter((record) => record.kind === 'hunt.issue')
    .map((record) => record.url);
  expect(urls).toStrictEqual(['none']);
});

test('a user whose hunt files nothing sees one hunt.issue event with none in the run log', async (t) => {
  const target = await harness(t, { hunterText: 'Nothing found.\nissue: none' });
  expect(await hunt(target.context, 2)).toBe(false);
  const urls = target.events
    .filter((record) => record.kind === 'hunt.issue')
    .map((record) => record.url);
  expect(urls).toStrictEqual(['none']);
});

test('a user whose hunt reply has a bare issue: line with a url on the next line sees one hunt.issue event with none, so the watch backs off', async (t) => {
  const target = await harness(t, {
    hunterText: 'Duplicate exists, see\nissue:\nhttps://github.com/acme/tool/issues/12\n',
  });
  expect(await hunt(target.context, 1)).toBe(false);
  const urls = target.events
    .filter((record) => record.kind === 'hunt.issue')
    .map((record) => record.url);
  expect(urls).toStrictEqual(['none']);
});

test('a user who hunts sees the hunter told to search and file issues in the repository of the configured remote', async (t) => {
  const target = await harness(t);
  await hunt(target.context, 1);
  const prompt = target.prompts[0]!.prompt;
  expect(prompt).toMatch(/gh issue list --repo github\.com\/acme\/tool --state all --search/);
  expect(prompt).toMatch(/gh issue create --repo github\.com\/acme\/tool --label "status:todo"/);
});

test('a user who hunts sees the hunter told to set the native status of each issue it files to Todo with gh api, and to go on when that call fails', async (t) => {
  const target = await harness(t);
  await hunt(target.context, 1);
  const prompt = target.prompts[0]!.prompt;
  expect(prompt).toMatch(
    /After each `gh issue create`, run `gh api --hostname github\.com -X PATCH repos\/acme\/tool\/issues\/<n> -f status=Todo`/,
  );
  expect(prompt).toMatch(/A failed status call does not stop you/);
});

test('a user whose remote points to a fork sees the hunter told to search and file issues in the fork', async (t) => {
  const target = await harness(t);
  target.context.repo.owner = 'me';
  target.context.repo.name = 'fork';
  await hunt(target.context, 1);
  const prompt = target.prompts[0]!.prompt;
  expect(prompt).toMatch(/gh issue list --repo github\.com\/me\/fork /);
  expect(prompt).toMatch(/gh issue create --repo github\.com\/me\/fork /);
  expect(prompt).not.toMatch(/acme\/tool/);
});

test('a user whose remote is on a GitHub Enterprise host sees the hunter told to name that host, and only an issue of that host counted', async (t) => {
  const target = await harness(t, {
    hunterText:
      'Filed.\nissue: https://github.example.com/acme/tool/issues/9\nissue: https://github.com/acme/tool/issues/3',
  });
  target.context.repo.host = 'github.example.com';
  expect(await hunter(target.context).hunt(2)).toBe(true);
  const prompt = target.prompts[0]!.prompt;
  expect(prompt).toMatch(/gh issue list --repo github\.example\.com\/acme\/tool /);
  expect(prompt).toMatch(/gh issue create --repo github\.example\.com\/acme\/tool /);
  expect(prompt).toMatch(
    /`gh api --hostname github\.example\.com -X PATCH repos\/acme\/tool\/issues\/<n> -f status=Todo`/,
  );
  const urls = target.events
    .filter((record) => record.kind === 'hunt.issue')
    .map((record) => record.url);
  expect(urls).toStrictEqual(['https://github.example.com/acme/tool/issues/9']);
});

test('a user whose remote uses the ssh.github.com endpoint sees the hunter told to file on github.com, and a github.com issue counted', async (t) => {
  const target = await harness(t, {
    hunterText: 'Filed.\nissue: https://github.com/acme/tool/issues/3',
  });
  target.context.repo.host = parseRemote('ssh://git@ssh.github.com:443/acme/tool.git').host;
  expect(await hunter(target.context).hunt(1)).toBe(true);
  const prompt = target.prompts[0]!.prompt;
  expect(prompt).toMatch(/gh issue list --repo github\.com\/acme\/tool /);
  expect(prompt).toMatch(/gh issue create --repo github\.com\/acme\/tool /);
  expect(prompt).not.toMatch(/ssh\.github\.com/);
  const urls = target.events
    .filter((record) => record.kind === 'hunt.issue')
    .map((record) => record.url);
  expect(urls).toStrictEqual(['https://github.com/acme/tool/issues/3']);
});

test('a user whose hunter reports an issue of another repository sees the hunt count it as nothing filed, so the watch backs off', async (t) => {
  const target = await harness(t, {
    hunterText:
      'Filed.\nissue: https://github.com/upstream/tool/issues/9\nissue: https://github.com/acme/tool-x/issues/3\nissue: https://github.com/acme/tool/pull/4',
  });
  expect(await hunter(target.context).hunt(1)).toBe(false);
  const urls = target.events
    .filter((record) => record.kind === 'hunt.issue')
    .map((record) => record.url);
  expect(urls).toStrictEqual(['none']);
});

test('a user whose hunter reports issues of the configured repository and of another one sees only the issue of the configured repository counted', async (t) => {
  const target = await harness(t, {
    hunterText:
      'Filed.\nissue: https://github.com/upstream/tool/issues/9\nissue: https://github.com/Acme/Tool/issues/10',
  });
  expect(await hunt(target.context, 2)).toBe(true);
  const urls = target.events
    .filter((record) => record.kind === 'hunt.issue')
    .map((record) => record.url);
  expect(urls).toStrictEqual(['https://github.com/Acme/Tool/issues/10']);
});

test('a user whose remote url holds the old name of a renamed repository sees an issue filed under the new name counted, and an issue of another repository not', async (t) => {
  const target = await harness(t, {
    canonicalSlug: 'Acme/Renamed',
    hunterText:
      'Filed.\nissue: https://github.com/acme/renamed/issues/9\nissue: https://github.com/upstream/tool/issues/3',
  });
  expect(await hunter(target.context).hunt(2)).toBe(true);
  const urls = target.events
    .filter((record) => record.kind === 'hunt.issue')
    .map((record) => record.url);
  expect(urls).toStrictEqual(['https://github.com/acme/renamed/issues/9']);
});

test('a user whose hunter reports only an issue of another repository sees none logged when GitHub cannot give the repository name', async (t) => {
  const target = await harness(t, {
    fail: 'repositorySlug',
    hunterText: 'Filed.\nissue: https://github.com/upstream/tool/issues/3',
  });
  expect(await hunter(target.context).hunt(1)).toBe(false);
  const urls = target.events
    .filter((record) => record.kind === 'hunt.issue')
    .map((record) => record.url);
  expect(urls).toStrictEqual(['none']);
  expect(!target.events.some((record) => record.kind === 'hunt.error')).toBeTruthy();
});

test('a user whose hunter fails sees a hunt.error event', async (t) => {
  const target = await harness(t, { fail: 'runAgent' });
  await expect(hunt(target.context, 1)).rejects.toThrow(/the port broke/);
  expect(target.events.some((record) => record.kind === 'hunt.error')).toBeTruthy();
});

test('a user whose hunt files nothing sees hunt.start and then hunt.end in the run log', async (t) => {
  const target = await harness(t);
  expect(await hunter(target.context).hunt(1)).toBe(false);
  const kinds = target.events
    .map((record) => record.kind)
    .filter((kind) => kind === 'hunt.start' || kind === 'hunt.end');
  expect(kinds).toStrictEqual(['hunt.start', 'hunt.end']);
});

test('a user whose hunter fails sees hunt.start, hunt.error and then hunt.end in the run log', async (t) => {
  const target = await harness(t, { fail: 'runAgent' });
  expect(await hunter(target.context).hunt(1)).toBe(false);
  const kinds = target.events
    .map((record) => record.kind)
    .filter(
      (kind) => typeof kind === 'string' && kind.startsWith('hunt.') && kind !== 'hunt.issue',
    );
  expect(kinds).toStrictEqual(['hunt.start', 'hunt.error', 'hunt.end']);
});

function huntEvents(target: Harness): unknown[] {
  return target.events
    .map((record) => record.kind)
    .filter(
      (kind) =>
        kind === 'usage' ||
        (typeof kind === 'string' && kind.startsWith('hunt.') && kind !== 'hunt.issue'),
    );
}

test('a user whose hunt files nothing sees the hunter start no agent at the next hunt while the base is unchanged, with a hunt.skip event and no hunt.start, hunt.end or usage event', async (t) => {
  const target = await harness(t);
  const watched = hunter(target.context);
  expect(await watched.hunt(1)).toBe(false);
  expect(await watched.hunt(1)).toBe(false);
  expect(await watched.hunt(1)).toBe(false);
  expect(roles(target)).toStrictEqual(['hunter']);
  expect(huntEvents(target)).toStrictEqual(['hunt.start', 'hunt.end', 'hunt.skip', 'hunt.skip']);
  const skip = target.events.find((record) => record.kind === 'hunt.skip');
  expect(skip?.reason).toBe('base unchanged');
  expect(target.hunts).toStrictEqual(['main', 'main', 'main']);
});

test('a user whose base moves after a hunt that files nothing sees the hunter hunt again at the next hunt, and skip again while the new base is unchanged', async (t) => {
  const plan: Plan = {};
  const target = await harness(t, plan);
  const watched = hunter(target.context);
  expect(await watched.hunt(1)).toBe(false);
  expect(await watched.hunt(1)).toBe(false);
  plan.baseCommit = 'moved';
  expect(await watched.hunt(1)).toBe(false);
  expect(await watched.hunt(1)).toBe(false);
  expect(roles(target)).toStrictEqual(['hunter', 'hunter']);
  expect(huntEvents(target)).toStrictEqual([
    'hunt.start',
    'hunt.end',
    'hunt.skip',
    'hunt.start',
    'hunt.end',
    'hunt.skip',
  ]);
});

test('a user whose hunt fails sees the hunter hunt again at the next hunt on an unchanged base', async (t) => {
  const target = await harness(t);
  const { ports } = target.context;
  const runAgent = ports.runAgent;
  ports.runAgent = async () => {
    throw new Error('The hunter agent did not finish in 1 ms.');
  };
  const watched = hunter(target.context);
  expect(await watched.hunt(1)).toBe(false);
  ports.runAgent = runAgent;
  expect(await watched.hunt(1)).toBe(false);
  expect(roles(target)).toStrictEqual(['hunter']);
  expect(huntEvents(target)).toStrictEqual([
    'hunt.start',
    'hunt.error',
    'hunt.end',
    'hunt.start',
    'hunt.end',
  ]);
});

test('a user whose hunt files an issue sees the hunter hunt again at the next hunt on an unchanged base', async (t) => {
  const target = await harness(t, {
    hunterText: 'Filed.\nissue: https://github.com/acme/tool/issues/9',
  });
  const watched = hunter(target.context);
  expect(await watched.hunt(1)).toBe(true);
  expect(await watched.hunt(1)).toBe(true);
  expect(roles(target)).toStrictEqual(['hunter', 'hunter']);
  expect(huntEvents(target)).toStrictEqual(['hunt.start', 'hunt.end', 'hunt.start', 'hunt.end']);
});

test('a user who starts a new run after a hunt that filed nothing sees the new run hunt once on the unchanged base', async (t) => {
  const target = await harness(t);
  expect(await hunter(target.context).hunt(1)).toBe(false);
  const next = hunter(target.context);
  expect(await next.hunt(1)).toBe(false);
  expect(await next.hunt(1)).toBe(false);
  expect(roles(target)).toStrictEqual(['hunter', 'hunter']);
  expect(huntEvents(target)).toStrictEqual([
    'hunt.start',
    'hunt.end',
    'hunt.start',
    'hunt.end',
    'hunt.skip',
  ]);
});

test('a user whose fetch of the remote fails after a hunt that filed nothing sees hunt.start, hunt.error and then hunt.end, and no hunter run', async (t) => {
  const target = await harness(t);
  const watched = hunter(target.context);
  expect(await watched.hunt(1)).toBe(false);
  target.context.ports.huntWorktree = async () => {
    throw new Error('the fetch broke');
  };
  expect(await watched.hunt(1)).toBe(false);
  expect(roles(target)).toStrictEqual(['hunter']);
  expect(huntEvents(target)).toStrictEqual([
    'hunt.start',
    'hunt.end',
    'hunt.start',
    'hunt.error',
    'hunt.end',
  ]);
});

test('a user who hunts gets a worktree at the remote base', async () => {
  const { repo, other } = await clones();
  const pushed = await commit(other, 'b.txt');
  await git(other, 'push', '-q', 'origin', 'main');
  const { path, commit: read } = await huntWorktree(repo, 'main', 'origin');
  expect(path).toBe(join(repo.root, '.worktrees', 'next-issue-hunt'));
  expect(await revision(path)).toBe(pushed);
  expect(read).toBe(pushed);
});

test('a user with a worktree at .worktrees/hunt keeps it and its edits when the hunter hunts', async () => {
  const { repo } = await clones();
  const mine = join(repo.root, '.worktrees', 'hunt');
  await git(repo.root, 'worktree', 'add', '-q', '-b', 'worktree-hunt', mine, 'origin/main');
  await writeFile(join(mine, 'a.txt'), 'edited\n');
  await writeFile(join(mine, 'untracked.txt'), 'untracked\n');
  const { path } = await huntWorktree(repo, 'main', 'origin');
  expect(path).toBe(join(repo.root, '.worktrees', 'next-issue-hunt'));
  expect(await git(mine, 'branch', '--show-current')).toBe('worktree-hunt');
  expect(await readFile(join(mine, 'a.txt'), 'utf8')).toBe('edited\n');
  expect(await readFile(join(mine, 'untracked.txt'), 'utf8')).toBe('untracked\n');
});

test('a user whose remote base starts tracking ignored hunt settings keeps the settings and sees no hunter run', async (t) => {
  const { repo, other } = await clones();
  const target = await harness(t);
  target.context.ports.huntWorktree = () => huntWorktree(repo, 'main', 'origin');
  const { path, commit: original } = await huntWorktree(repo, 'main', 'origin');
  const name = 'settings.local.json';
  const settings = '{"port": 8080}\n';
  const file = join(path, name);
  await appendFile(join(repo.root, '.git', 'info', 'exclude'), `\n${name}\n`);
  await writeFile(file, settings);
  await git(path, 'check-ignore', name);
  await commit(other, name);
  await git(other, 'push', '-q', 'origin', 'main');

  await hunter(target.context).hunt(1);

  expect(await readFile(file, 'utf8')).toBe(settings);
  expect(await revision(path)).toBe(original);
  expect(roles(target)).toStrictEqual([]);
  expect(huntEvents(target)).toStrictEqual(['hunt.start', 'hunt.error', 'hunt.end']);
});

test('a user who hunts again gets the hunt worktree reset to the new remote base', async () => {
  const { repo, other } = await clones();
  const { path } = await huntWorktree(repo, 'main', 'origin');
  await writeFile(join(path, 'a.txt'), 'changed\n');
  await writeFile(join(path, 'stray.txt'), 'stray\n');
  await writeFile(join(path, 'b.txt'), 'disposable output\n');
  await commit(path, 'local.txt');
  const pushed = await commit(other, 'b.txt');
  await git(other, 'push', '-q', 'origin', 'main');
  expect(await huntWorktree(repo, 'main', 'origin')).toStrictEqual({ path, commit: pushed });
  expect(await revision(path)).toBe(pushed);
  expect(await git(path, 'status', '--porcelain')).toBe('');
  expect(existsSync(join(path, 'stray.txt'))).toBe(false);
});

test('a user whose hunter left a branch checked out gets the next hunt on a detached HEAD at the remote base, with the branch kept', async () => {
  const { repo, other } = await clones();
  const { path } = await huntWorktree(repo, 'main', 'origin');
  await git(path, 'checkout', '-q', '-b', '3');
  const kept = await commit(path, 'kept.txt');
  const pushed = await commit(other, 'b.txt');
  await git(other, 'push', '-q', 'origin', 'main');
  expect(await huntWorktree(repo, 'main', 'origin')).toStrictEqual({ path, commit: pushed });
  expect(await revision(path)).toBe(pushed);
  expect(await git(path, 'branch', '--show-current')).toBe('');
  expect(await git(repo.root, 'rev-parse', '3')).toBe(kept);
});

test('a user who hunts sees the hunter count only issues that the watch can claim', async (t) => {
  const open = [7, 8, 9, 10].map((number) => ({ ...ISSUE, number }));
  open[2]!.labels = ['status:todo', 'status:in-progress'];
  open[3]!.labels = ['status:todo', 'status:done'];
  const target = await harness(t, { open, config: { huntCap: 3 } });
  target.context.ports.openBlockers = async (_repo, number) => (number === 8 ? ['#3'] : []);
  const watched = hunter(target.context);
  expect(watched.cap).toBe(3);
  expect((await watched.ready(new Set(), new Set())).map((issue) => issue.number)).toStrictEqual([
    7,
  ]);
});

test('a user who hunts sees the hunter count an issue blocked only by running or claimable issues of the same repository, and not one with a blocker that cannot move', async (t) => {
  const labelled = (number: number, labels: string[]) => ({ ...ISSUE, number, labels });
  const open = [
    labelled(7, ['status:todo']),
    labelled(8, ['status:todo']),
    labelled(9, ['status:todo']),
    labelled(10, ['status:todo']),
    labelled(11, ['status:todo']),
    labelled(12, ['status:todo']),
    labelled(13, ['status:todo']),
    labelled(14, ['status:todo']),
    labelled(20, ['status:todo', 'status:in-progress']),
    labelled(21, ['status:todo', 'status:needs-human']),
    labelled(22, ['status:todo', 'status:blocked']),
    labelled(23, ['status:todo', 'status:done']),
  ];
  const blockers: Record<number, string[]> = {
    7: ['#20'],
    8: ['#9', '#20'],
    10: ['#21'],
    11: ['#22'],
    12: ['#23'],
    13: ['#30'],
    14: ['acme/other#9'],
    9: [],
  };
  const target = await harness(t, { open });
  target.context.ports.openBlockers = async (_repo, number) => blockers[number] ?? ['#9', '#30'];
  expect(
    (await hunter(target.context).ready(new Set([20]), new Set())).map((issue) => issue.number),
  ).toStrictEqual([7, 8, 9]);
});

test('a user who hunts sees the hunter leave out an issue that failed earlier in the run, and an issue blocked only by it', async (t) => {
  const open = [7, 8, 9].map((number) => ({ ...ISSUE, number }));
  const target = await harness(t, { open });
  target.context.ports.openBlockers = async (_repo, number) => (number === 8 ? ['#7'] : []);
  expect(
    (await hunter(target.context).ready(new Set(), new Set([7]))).map((issue) => issue.number),
  ).toStrictEqual([9]);
});

test('a user who hunts with 100 ready issues sees the hunter read their blockers one at a time and count them all', async (t) => {
  const open = Array.from({ length: 100 }, (_value, index) => ({ ...ISSUE, number: index + 1 }));
  const target = await harness(t, { open });
  let inFlight = 0;
  let peak = 0;
  target.context.ports.openBlockers = async () => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setImmediate(resolve));
    inFlight -= 1;
    return [];
  };
  const ready = await hunter(target.context).ready(new Set(), new Set());
  expect(ready.length).toBe(100);
  expect(peak).toBe(1);
});

test('a user who hunts sees each back-off wait of the hunter in the run log', async (t) => {
  const target = await harness(t);
  await hunter(target.context).wait(1, AbortSignal.abort());
  const event = target.events.find((record) => record.kind === 'hunt.wait');
  expect(event?.minutes).toBe(1);
});

test('a user who hunts sees the hunter busy only during a hunt', async (t) => {
  const target = await harness(t);
  const watched = hunter(target.context);
  expect(watched.busy()).toBe(false);
  const hunting = watched.hunt(1);
  expect(watched.busy()).toBe(true);
  await hunting;
  expect(watched.busy()).toBe(false);
});

test('a user whose hunt fails sees the hunter report the failure so the watch backs off', async (t) => {
  const target = await harness(t, { fail: 'runAgent' });
  expect(await hunter(target.context).hunt(1)).toBe(false);
});

test('a user whose hunt reply has no issue line sees the hunter report it so the watch backs off', async (t) => {
  const target = await harness(t, { hunterText: 'Nothing found.' });
  expect(await hunter(target.context).hunt(1)).toBe(false);
});

async function labelledHunt(t: TestContext, name: string, labels: string, create = '') {
  const dir = await tempDir();
  const file = join(dir, 'labels');
  await writeFile(file, labels);
  const refusal = create === '' ? '' : `echo "${create}" >&2; exit 1;`;
  await installGh(
    t,
    dir,
    `#!/bin/sh
case "$1 $2" in
  "api --hostname") jq -Rn '[inputs | {name: .}]' "${file}" ;;
  "label create")
    ${refusal}
    if grep -qix -- "$3" "${file}"; then echo "label with name $3 already exists" >&2; exit 1; fi
    echo "$3" >> "${file}" ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`,
  );
  const target = await harness(t, {
    hunterText: `Found it.\nissue: https://github.com/acme/${name}/issues/9`,
  });
  target.context.repo.name = name;
  target.context.ports.ensureLabel = ensureLabel;
  return { target, file };
}

test('a user whose repository holds the ready and hunt labels in another case sees the hunter run and file an issue, with no hunt.error event', async (t) => {
  const { target, file } = await labelledHunt(t, 'label-case', 'Status:Todo\nSource:Hunt\n');
  expect(await hunter(target.context).hunt(1)).toBe(true);
  expect(target.prompts.length).toBe(1);
  expect(!target.events.some((record) => record.kind === 'hunt.error')).toBeTruthy();
  expect(await readFile(file, 'utf8')).toBe(
    'Status:Todo\nSource:Hunt\nseverity:high\nseverity:medium\nseverity:low\n',
  );
});

test('a user whose repository holds over 1,000 labels, with the ready and hunt labels last, sees the hunter run and file an issue, with no hunt.error event', async (t) => {
  const others = Array.from({ length: 1000 }, (_, index) => `other-${index}\n`).join('');
  const { target } = await labelledHunt(t, 'label-many', `${others}status:todo\nsource:hunt\n`);
  expect(await hunter(target.context).hunt(1)).toBe(true);
  expect(target.prompts.length).toBe(1);
  expect(!target.events.some((record) => record.kind === 'hunt.error')).toBeTruthy();
});

test('a user whose hunt label was created by someone else after the harness read the labels sees the next hunt run, with no hunt.error event', async (t) => {
  const { target, file } = await labelledHunt(t, 'label-stale', 'status:todo\n');
  await ensureLabel(target.context.repo, 'status:todo');
  await writeFile(file, 'status:todo\nsource:hunt\n');
  expect(await hunter(target.context).hunt(1)).toBe(true);
  expect(await hunter(target.context).hunt(1)).toBe(true);
  expect(target.prompts.length).toBe(2);
  expect(!target.events.some((record) => record.kind === 'hunt.error')).toBeTruthy();
});

test('a user who deletes the ready and hunt labels after the harness read the labels sees the next hunt create them again before the hunter runs', async (t) => {
  const { target, file } = await labelledHunt(t, 'label-deleted', 'status:todo\nsource:hunt\n');
  expect(await hunter(target.context).hunt(1)).toBe(true);
  await writeFile(file, '');
  let labelsAtHunt = '';
  const runAgent = target.context.ports.runAgent;
  target.context.ports.runAgent = async (...args) => {
    labelsAtHunt = await readFile(file, 'utf8');
    return runAgent(...args);
  };
  expect(await hunter(target.context).hunt(1)).toBe(true);
  expect(labelsAtHunt).toBe(
    'status:todo\nsource:hunt\nseverity:high\nseverity:medium\nseverity:low\n',
  );
  expect(!target.events.some((record) => record.kind === 'hunt.error')).toBeTruthy();
});

test('a user whose hunt label create fails for another reason sees the hunt fail with a hunt.error event and no hunter run', async (t) => {
  const { target } = await labelledHunt(t, 'label-denied', '', 'permission denied');
  expect(await hunter(target.context).hunt(1)).toBe(false);
  expect(target.prompts.length).toBe(0);
  const error = target.events.find((record) => record.kind === 'hunt.error');
  expect(String(error?.error)).toMatch(/permission denied/);
});

test('a user whose issues hold the ready label in another case sees the hunter count them as ready', async (t) => {
  const open = [7, 8].map((number) => ({ ...ISSUE, number, labels: ['Status:Todo'] }));
  const target = await harness(t, { open, config: { huntCap: 2 } });
  expect(
    (await hunter(target.context).ready(new Set(), new Set())).map((issue) => issue.number),
  ).toStrictEqual([7, 8]);
});

test('a user who lowers the hunt severity after a hunt that filed nothing sees the hunter hunt again at the new level on an unchanged base', async (t) => {
  const target = await harness(t);
  let severity: 'high' | 'medium' | 'low' = 'high';
  target.context.huntSeverity = () => severity;
  const watched = hunter(target.context);
  expect(await watched.hunt(1)).toBe(false);
  severity = 'low';
  expect(await watched.hunt(1)).toBe(false);
  expect(roles(target)).toStrictEqual(['hunter', 'hunter']);
  expect(target.prompts[1]!.prompt).toMatch(/File high, medium and low findings\./);
});
