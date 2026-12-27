import { expect, test } from 'vitest';
import { PORTS } from '../src/worker/ports.mts';
import { clones, git } from './clones.mts';
import { harness } from './harness.mts';
import { landedNames, useGit } from './real-git.mts';

const ISSUE = {
  number: 7,
  title: 'Add a flag',
  body: 'Please add it.',
  createdAt: '2026-01-01T00:00:00Z',
  labels: [],
};

test('a user who answers an implementer question on a fresh issue does not land the fixture the first setup committed', async (t) => {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  const config = {
    commands: {
      setup:
        'if ! test -f fixture.txt; then cp a.txt fixture.txt && git add fixture.txt && git commit -qm fixture; fi',
      format: 'true',
      typecheck: 'true',
      lint: 'true',
      testChanged: 'true',
    },
  };
  const first = await harness(t, {
    root: repo.root,
    config,
    implementerText: ['question: 1. Which flag? A. yes (recommended) B. no'],
  });
  useGit(first, async () => undefined);
  Object.assign(first.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  const firstReport = await first.run();
  expect(firstReport.reason, firstReport.reason).toBe('questions');

  const second = await harness(t, {
    root: repo.root,
    saved: (await first.state())!,
    issue: ISSUE,
    config,
  });
  useGit(second, async () => undefined);
  Object.assign(second.context.ports, { runSetup: PORTS.runSetup, runCheck: PORTS.runCheck });
  const secondReport = await second.run();
  expect(secondReport.outcome, secondReport.reason).toBe('done');
  const names = await landedNames(other);
  expect(names.includes('fixture.txt'), `landed: ${names.join(',')}`).toBe(false);
});
