import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { worktreePath } from '../src/shared/worktree.mts';
import { clones, git } from './clones.mts';
import { harness, ISSUE, result } from './harness.mts';
import { useGit, writeFiles } from './real-git.mts';

const ANSWERED = [
  { author: 'maintainer', body: '### next-issue · Hand-over: needs help\n\nThe run failed.' },
  { author: 'maintainer', body: 'I finished a part in the worktree, carry on.' },
];

const KEPT = { agent: 'agent', person: 'person', tracked: 'person', asking: 'missing' };

async function read(cwd: string, name: string): Promise<string> {
  const text = await readFile(join(cwd, name), 'utf8').catch(() => 'missing');
  return text.trim();
}

async function edits(cwd: string, readFrom = read) {
  return {
    agent: await readFrom(cwd, 'agent.txt'),
    person: await readFrom(cwd, 'person.txt'),
    tracked: await readFrom(cwd, 'a.txt'),
    asking: await readFrom(cwd, 'asking.txt'),
  };
}

async function committed(root: string, name: string): Promise<string> {
  return git(root, 'show', `${ISSUE.number}:${name}`).catch(() => 'missing');
}

for (const { asking, askingRole, replies } of [
  {
    asking: 'whose implementer then asks a question',
    askingRole: 'implementer',
    replies: { qa: 'no-tests: docs only', implementer: 'question: 1. Which flag? A. yes B. no' },
  },
  {
    asking: 'whose QA agent then finds nothing to test',
    askingRole: 'qa',
    replies: { qa: 'no-tests: docs only', implementer: 'no change' },
  },
] as const) {
  for (const stopping of ['', ', even when a stop arrives while the edits are put back']) {
    test(`a user who edits the kept worktree of an issue whose agent timed out and ${asking} finds those edits and none of that agent's edits${stopping}`, async (t) => {
      const { repo } = await clones();
      await git(repo.root, 'config', 'user.name', 't');
      await git(repo.root, 'config', 'user.email', 't@t');
      const first = await harness(t, { root: repo.root });
      useGit(first, async () => undefined);
      first.context.ports.runAgent = async (_recorder, request) => {
        if (request.name !== askingRole) {
          return result(replies.qa);
        }
        await writeFiles(request.cwd, { 'agent.txt': 'agent\n' });
        throw new Error(`The ${request.name} agent did not finish in 1800000 ms.`);
      };
      const failed = await first.run();
      expect([failed.outcome, failed.handedOver]).toStrictEqual(['error', true]);
      const worktree = worktreePath(repo, ISSUE.number);
      expect(await read(worktree, 'agent.txt')).toBe('agent');
      await writeFiles(worktree, { 'person.txt': 'person\n', 'a.txt': 'person\n' });

      const retry = await harness(t, { root: repo.root, thread: ANSWERED });
      useGit(retry, async () => undefined);
      const seenByImplementer: Array<Awaited<ReturnType<typeof edits>>> = [];
      let asked = false;
      retry.context.ports.runAgent = async (_recorder, request) => {
        if (request.name === 'implementer') {
          seenByImplementer.push(await edits(request.cwd));
        }
        if (request.name === askingRole) {
          asked = true;
          await writeFile(join(request.cwd, 'asking.txt'), 'asking\n');
          await writeFile(join(request.cwd, 'a.txt'), 'asking\n');
        }
        return result(request.name === 'qa' ? replies.qa : replies.implementer);
      };
      if (stopping !== '') {
        const discard = retry.context.ports.discardChanges;
        retry.context.ports.discardChanges = async (...parameters) => {
          const discarded = await discard(...parameters);
          if (asked) {
            retry.stopNow();
          }
          return discarded;
        };
      }
      await retry.run();

      if (stopping === '') {
        expect(seenByImplementer).toStrictEqual([KEPT]);
      }
      const commitsEdits = askingRole === 'qa' && stopping === '';
      const found = commitsEdits ? await edits(repo.root, committed) : await edits(worktree);
      expect(found).toStrictEqual(KEPT);
    });
  }
}
