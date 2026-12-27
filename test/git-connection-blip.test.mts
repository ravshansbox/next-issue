import { readFile, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, type TestContext, test } from 'vitest';
import { must } from '../src/shared/exec.mts';
import { setRetrySleep } from '../src/shared/gh.mts';
import { fetchBase } from '../src/shared/git.mts';
import { clones, git } from './clones.mts';
import { fakeClock } from './fake-clock.mts';
import { harness } from './harness.mts';
import { landedNames, useGit } from './real-git.mts';
import { tempDir } from './temp-dir.mts';

beforeEach(() => setRetrySleep(fakeClock().sleep));
afterEach(() => setRetrySleep());

const UNRESOLVED_HOST =
  "fatal: unable to access 'https://github.com/acme/tool.git/': Could not resolve host: github.com";

async function failGit(
  t: TestContext,
  command: string,
  { times, message = UNRESOLVED_HOST }: { times: number; message?: string },
): Promise<{ start: () => Promise<void>; tries: () => Promise<number> }> {
  const real = await must('sh', ['-c', 'command -v git']);
  const dir = await tempDir();
  const started = join(dir, 'started');
  const log = join(dir, 'tries');
  const output = join(dir, 'message');
  await writeFile(output, `${message}\n`);
  await writeFile(log, '');
  await writeFile(
    join(dir, 'git'),
    `#!/bin/sh
case " $* " in
  *" ${command} "*)
    if [ -e "${started}" ]; then
      echo try >>"${log}"
      if [ "$(wc -l <"${log}")" -le ${times} ]; then
        cat "${output}" >&2
        exit 128
      fi
    fi ;;
esac
exec "${real}" "$@"
`,
    { mode: 0o755 },
  );
  const path = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${path}`;
  t.onTestFinished(() => {
    process.env.PATH = path;
  });
  return {
    start: () => writeFile(started, ''),
    tries: async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean).length,
  };
}

async function realGitHarness(t: TestContext) {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const target = await harness(t, { root: repo.root });
  useGit(target, async () => undefined);
  return { target, other };
}

function afterChecks(
  target: Awaited<ReturnType<typeof harness>>,
  action: () => Promise<void>,
): void {
  const waitForCiChecks = target.context.ports.waitForCiChecks;
  target.context.ports.waitForCiChecks = async (...args) => {
    const state = await waitForCiChecks(...args);
    await action();
    return state;
  };
}

test('a user whose connection drops for one git fetch when an issue starts gets the issue done, not handed over', async (t) => {
  const { target, other } = await realGitHarness(t);
  const fetch = await failGit(t, 'fetch origin', { times: 1 });
  await fetch.start();

  const report = await target.run();

  expect(await fetch.tries()).toBeGreaterThan(1);
  expect(report).toMatchObject({ outcome: 'done' });
  expect(await landedNames(other)).toContain('implementer.txt');
});

test('a user whose connection drops for one git fetch after the checks of a landed change pass gets the issue done, and the run goes on', async (t) => {
  const { target, other } = await realGitHarness(t);
  const fetch = await failGit(t, 'fetch origin', { times: 1 });
  afterChecks(target, fetch.start);

  const report = await target.run();

  expect(await fetch.tries()).toBeGreaterThan(1);
  expect(await landedNames(other)).toContain('implementer.txt');
  expect(report).toMatchObject({ outcome: 'done' });
  expect(report.halt).toBe(undefined);
});

test('a user whose connection drops for one git ls-remote of the issue branch when an issue starts gets the issue done, not handed over', async (t) => {
  const { target, other } = await realGitHarness(t);
  const listing = await failGit(t, 'ls-remote --refs origin refs/heads/7', { times: 1 });
  await listing.start();

  const report = await target.run();

  expect(await listing.tries()).toBeGreaterThan(1);
  expect(report).toMatchObject({ outcome: 'done' });
  expect(await landedNames(other)).toContain('implementer.txt');
});

test('a user who stays offline when an issue starts does not get the issue landed', async (t) => {
  const { target, other } = await realGitHarness(t);
  const fetch = await failGit(t, 'fetch origin', { times: 1000 });
  await fetch.start();

  const report = await target.run();

  expect(report).toMatchObject({ outcome: 'error' });
  expect(await landedNames(other)).not.toContain('implementer.txt');
});

test('a user who goes offline after the checks of a landed change pass gets the issue handed over and the base left unsettled', async (t) => {
  const { target } = await realGitHarness(t);
  const fetch = await failGit(t, 'fetch origin', { times: 1000 });
  afterChecks(target, fetch.start);

  const report = await target.run();

  expect(report.outcome).toBe('needs-human');
  expect(report.halt).toBe(undefined);
});

test('a user who stays offline sees a git fetch give up after 3 tries, as a gh call does', async (t) => {
  const { repo } = await clones();
  const fetch = await failGit(t, 'fetch origin', { times: 1000 });
  await fetch.start();

  await expect(fetchBase(repo.root, 'main', 'origin')).rejects.toThrow('Could not resolve host');

  expect(await fetch.tries()).toBe(3);
});

describe.each([
  [
    'an HTTPS connection cannot be opened',
    "fatal: unable to access 'https://github.com/acme/tool.git/': Failed to connect to github.com port 443 after 75003 ms: Couldn't connect to server",
  ],
  [
    'an HTTPS connection is reset',
    "fatal: unable to access 'https://github.com/acme/tool.git/': Recv failure: Connection reset by peer",
  ],
  [
    'an SSH host name cannot be resolved',
    'ssh: Could not resolve hostname github.com: nodename nor servname provided, or not known\nfatal: Could not read from remote repository.',
  ],
  [
    'an SSH connection times out',
    'ssh: connect to host github.com port 22: Operation timed out\nfatal: Could not read from remote repository.',
  ],
  [
    'an HTTPS transfer closes part way',
    'error: RPC failed; curl 18 transfer closed with outstanding read data remaining\nfatal: early EOF',
  ],
  [
    'an HTTP/2 stream is cut part way',
    'error: RPC failed; curl 92 HTTP/2 stream 0 was not closed cleanly: CANCEL (err 8)',
  ],
  [
    'an SSH connection breaks part way',
    'client_loop: send disconnect: Broken pipe\nfatal: early EOF',
  ],
])('when %s once', (_fault, message) => {
  test('a user gets the base branch fetched on the next try', async (t) => {
    const { repo } = await clones();
    const fetch = await failGit(t, 'fetch origin', { times: 1, message });
    await fetch.start();

    await expect(fetchBase(repo.root, 'main', 'origin')).resolves.toBe('refs/remotes/origin/main');

    expect(await fetch.tries()).toBe(2);
  });
});

test.for([
  [
    'an SSH login is refused',
    'git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.',
  ],
  [
    'an HTTPS login is refused',
    "fatal: Authentication failed for 'https://github.com/acme/tool.git/'",
  ],
])('a user whose git fetch fails because %s sees it fail at once', async ([, message], t) => {
  const { repo } = await clones();
  const fetch = await failGit(t, 'fetch origin', { times: 1000, message });
  await fetch.start();

  await expect(fetchBase(repo.root, 'main', 'origin')).rejects.toThrow('fatal:');

  expect(await fetch.tries()).toBe(1);
});

test('a user who fetches a branch that the remote does not have sees the fetch fail at once', async (t) => {
  const { repo } = await clones();
  const fetch = await failGit(t, 'fetch origin', { times: 0 });
  await fetch.start();

  await expect(fetchBase(repo.root, 'missing', 'origin')).rejects.toThrow(
    "couldn't find remote ref",
  );

  expect(await fetch.tries()).toBe(1);
});
