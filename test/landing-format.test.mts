import { appendFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import type { AgentRequest } from '../src/worker/agents.mts';
import type { Recorder } from '../src/worker/observe.mts';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { HARNESS_COMMANDS, harness, roles } from './harness.mts';
import { pushBase, remoteMain, useGit } from './real-git.mts';

const INSTALL_FORMATTER = 'cp formatter.cfg .formatter';

const FORMAT_BY_INSTALLED_FORMATTER =
  'for file in *.txt; do if grep -q lower .formatter; then tr A-Z a-z < "$file"; else tr a-z A-Z < "$file"; fi > "$file.tmp" && mv "$file.tmp" "$file"; done';

test('a user whose base upgrades its formatter while an issue is in review gets the change landed with the formatting of the upgraded formatter', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  await appendFile(join(repo.root, '.git', 'info', 'exclude'), '.formatter\n');
  await pushBase(other, { 'formatter.cfg': 'upper\n', 'a.txt': 'A.TXT\n' });
  const target = await harness(t, {
    root: repo.root,
    config: {
      commands: {
        ...HARNESS_COMMANDS,
        setup: INSTALL_FORMATTER,
        format: FORMAT_BY_INSTALLED_FORMATTER,
      },
    },
  });
  useGit(target, async () => undefined);
  const { ports } = target.context;
  const agent = ports.runAgent;
  Object.assign(ports, {
    runSetup: PORTS.runSetup,
    runFormat: PORTS.runFormat,
    runAgent: async (recorder: Recorder, request: AgentRequest) => {
      if (request.name === 'reviewer') {
        await pushBase(other, { 'formatter.cfg': 'lower\n', 'a.txt': 'a.txt\n' });
      }
      return agent(recorder, request);
    },
  });
  expect((await target.run()).outcome).toBe('done');
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer']);
  const landed = await remoteMain(other);
  expect([
    await git(other, 'show', `${landed}:a.txt`),
    await git(other, 'show', `${landed}:implementer.txt`),
  ]).toStrictEqual(['a.txt', 'implementer']);
});

test('a user whose upgraded formatter undoes the approved edit gets an empty change hand-over without a push to the base', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  await appendFile(join(repo.root, '.git', 'info', 'exclude'), '.formatter\n');
  await pushBase(other, { 'formatter.cfg': 'upper\n', 'a.txt': 'a.txt\n' });
  const target = await harness(t, {
    root: repo.root,
    config: {
      commands: {
        ...HARNESS_COMMANDS,
        setup: INSTALL_FORMATTER,
        format: FORMAT_BY_INSTALLED_FORMATTER,
      },
    },
  });
  const { ports } = target.context;
  const agent = ports.runAgent;
  let upgradedBase: string | undefined;
  useGit(target, async () => undefined);
  Object.assign(ports, {
    runSetup: PORTS.runSetup,
    runFormat: PORTS.runFormat,
    runAgent: async (recorder: Recorder, request: AgentRequest) => {
      if (request.name === 'implementer') {
        await writeFile(join(request.cwd, 'a.txt'), 'A.TXT\n');
      } else if (request.name === 'reviewer') {
        await pushBase(other, { 'formatter.cfg': 'lower\n' });
        upgradedBase = await remoteMain(other);
      }
      return agent(recorder, request);
    },
  });

  const report = await target.run();

  expect(target.closed).toStrictEqual([]);
  expect(report.reason).toBe('empty change');
  expect(await remoteMain(other)).toBe(upgradedBase);
});
