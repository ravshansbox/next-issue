import { spawn } from 'node:child_process';
import { type TestContext, expect, test, vi } from 'vitest';
import { parseArgs } from '../src/shared/args.mts';
import type { Fields } from '../src/shared/render.mts';
import { PORTS } from '../src/worker/ports.mts';
import { runRepo } from '../src/worker/run.mts';
import { onOff } from '../src/worker/switch.mts';
import { fileURLToPath } from 'node:url';
import { installGh } from './fake-gh.mts';
import { repository, until, writeConfig } from './helpers.mts';
import { tempDir } from './temp-dir.mts';

const CLI = fileURLToPath(new URL('../src/cli.mts', import.meta.url));

process.env.HOME = await tempDir();

const READY = `'[{"number":7,"title":"Add a flag","body":"","createdAt":"2026-01-01T00:00:00Z","labels":[{"name":"status:todo"}]}]'`;

const GH = `#!/bin/sh
case "$*" in
  "issue list "*"--state closed"*"--repo github.com/acme/new-name"*) echo '[{"number":5}]' ;;
  "issue list "*"--json number,title,url,createdAt --repo github.com/acme/new-name")
    echo '[{"number":9,"title":"Pick a name","url":"https://github.com/acme/new-name/issues/9","createdAt":"2026-01-01T00:00:00Z","labels":[{"name":"status:needs-human"}]}]' ;;
  "issue list "*"--state open"*"--repo github.com/acme/new-name"*) echo ${READY} ;;
  "issue list "*) echo '[]' ;;
  "issue view 5 "*) echo '{"state":"CLOSED","url":"https://github.com/acme/new-name/issues/5","labels":[{"name":"status:todo"}]}' ;;
  "issue edit 5 "*) ;;
  "repo view "*) echo '{"nameWithOwner":"acme/new-name","defaultBranchRef":{"name":"main"}}' ;;
  *"/issues/7/dependencies/blocked_by"*)
    echo '[{"number":3,"state":"open","repository_url":"https://api.github.com/repos/acme/new-name"}]' ;;
  *"/issues/7 "*) echo '{"repository_url":"https://api.github.com/repos/acme/new-name"}' ;;
  "api "*" repos/acme/old-name "*) echo '{"full_name":"acme/new-name"}' ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;

async function renamedClone(t: TestContext, script = GH): Promise<string> {
  const root = await repository('git@github.com:acme/old-name.git');
  await installGh(t, await tempDir(), script);
  return root;
}

function command(t: TestContext, root: string, argv: string[], input = ''): Promise<string> {
  const child = spawn(process.execPath, [CLI, ...argv], { cwd: root, env: process.env });
  t.onTestFinished(() => {
    child.kill('SIGKILL');
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  child.stdin.end(input);
  return new Promise((resolve) => child.on('close', () => resolve(output)));
}

test('a user whose remote url holds the old name of a renamed repository starts a run and sees its ready issue found', async (t) => {
  const root = await renamedClone(t);
  const records: Fields[] = [];
  await runRepo(root, parseArgs(['start', '--watch', 'off']), {
    interrupts: { afterIssue: () => false, afterRound: () => false, sleep: async () => false },
    watching: onOff(false),
    output: () => undefined,
    onEvent: (record) => {
      records.push(record);
    },
  });
  expect(records.find((record) => record.kind === 'issues')).toMatchObject({ open: 1 });
  expect(records.find((record) => record.kind === 'issue.skip')).toMatchObject({
    issue: 7,
    reason: 'blocked',
    blockers: ['#3'],
  });
});

test('a user whose remote url holds the old name of a renamed repository lists hand-overs and sees the waiting issue', async (t) => {
  const root = await renamedClone(t);
  const output = await command(t, root, ['hand-over'], JSON.stringify({ action: 'list' }));
  expect(JSON.parse(output)).toMatchObject({ issues: [{ number: 9, title: 'Pick a name' }] });
});

test('a user whose remote url holds the old name of a renamed repository runs clean and gets the status label of a closed issue removed', async (t) => {
  const root = await renamedClone(t);
  const output = await command(t, root, ['clean', '--yes']);
  expect(output).toContain('deleted labels status:todo');
});

async function huntingRun(t: TestContext, script: string) {
  const root = await renamedClone(t, script);
  await writeConfig(root, { huntCap: 1 });
  vi.spyOn(PORTS, 'ensureLabel').mockResolvedValue(undefined);
  vi.spyOn(PORTS, 'huntWorktree').mockResolvedValue({ path: root, commit: 'base' });
  vi.spyOn(PORTS, 'discardChanges').mockResolvedValue(false);
  const runAgent = vi.spyOn(PORTS, 'runAgent').mockResolvedValue({
    text: 'issue: https://github.com/acme/new-name/issues/11',
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    toolCalls: 0,
    ms: 0,
    turns: 1,
  });
  const watching = onOff(true);
  const records: Fields[] = [];
  let stopped = false;
  let releaseClaim = () => {};
  const claim = new Promise<void>((resolve) => (releaseClaim = resolve));
  const ended = runRepo(root, parseArgs(['start', '--watch', 'on', '--hunt', 'on']), {
    interrupts: {
      afterIssue: () => stopped,
      afterRound: () => false,
      sleep: (_ms, woken) =>
        new Promise((resolve) => {
          woken?.addEventListener('abort', () => resolve(false), { once: true });
        }),
    },
    hunting: onOff(true),
    watching,
    beforeClaim: () => claim,
    output: () => undefined,
    onEvent: (record) => records.push(record),
  });
  t.onTestFinished(async () => {
    stopped = true;
    releaseClaim();
    watching.set(false);
    await ended;
  });
  await until(() => records.some((record) => record.kind === 'hunt.wait'), 'the hunter to wait');
  return { records, runAgent };
}

test('a user whose remote url holds the old name of a renamed repository sees a ready issue count towards huntCap so the hunter does not run', async (t) => {
  const { runAgent } = await huntingRun(
    t,
    GH.replace('"number":3,"state":"open"', '"number":3,"state":"closed"'),
  );
  expect(runAgent).not.toHaveBeenCalled();
});

test('a user whose remote url holds the old name of a renamed repository sees an issue the hunter files under the new name recorded', async (t) => {
  const { records } = await huntingRun(t, GH.replace(READY, `'[]'`));
  expect(records.filter((record) => record.kind === 'hunt.issue')).toMatchObject([
    { url: 'https://github.com/acme/new-name/issues/11' },
  ]);
});
