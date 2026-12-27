import { expect, type TestContext, test } from 'vitest';
import { clones, git } from './clones.mts';
import { harness, ISSUE, type Plan } from './harness.mts';
import { landedFiles, useGit } from './real-git.mts';
import { newState } from '../src/shared/state.mts';
import { worktreePath } from '../src/shared/worktree.mts';
import { PORTS } from '../src/worker/ports.mts';

const BASE = '42';

async function numberedBase() {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  await git(other, 'push', '-q', 'origin', `main:${BASE}`);
  await git(repo.root, 'fetch', '-q', 'origin');
  await git(repo.root, 'branch', '--no-track', BASE, `origin/${BASE}`);
  const head = await git(repo.root, 'rev-parse', BASE);
  return { root: repo.root, other, head };
}

async function onNumberedBase(t: TestContext, root: string, plan: Plan) {
  const target = await harness(t, { ...plan, root });
  target.context.base = BASE;
  useGit(target, async () => undefined);
  const {
    deleteBranch,
    deleteRemoteBranch,
    disputeBranches,
    issueBranches,
    linkedWorktree,
    pushBranch,
    remoteBranchHead,
  } = PORTS;
  Object.assign(target.context.ports, {
    deleteBranch,
    deleteRemoteBranch,
    disputeBranches,
    issueBranches,
    linkedWorktree,
    pushBranch,
    remoteBranchHead,
  });
  return target;
}

async function baseHeads(root: string) {
  const remote = await git(root, 'ls-remote', 'origin', `refs/heads/${BASE}`);
  const local = await git(root, 'for-each-ref', '--format=%(objectname)', `refs/heads/${BASE}`);
  return { local, remote: remote.split('\t')[0] };
}

test('a run that starts issue 42 in a repository with default branch 42 reports the name collision and leaves the base without new commits', async (t) => {
  const { root, head } = await numberedBase();
  const target = await onNumberedBase(t, root, { issue: { ...ISSUE, number: 42 } });

  const report = await target.run();

  expect(await baseHeads(root)).toStrictEqual({ local: head, remote: head });
  expect(report.outcome).toBe('error');
  expect(report.reason ?? '').toMatch(/base|default/i);
  expect(report.reason ?? '').toMatch(/\b42\b/);
  expect(target.prompts).toStrictEqual([]);
});

test('a run that resumes saved issue 42 in a repository with default branch 42 reports the name collision and leaves the base without new commits', async (t) => {
  const { root, head } = await numberedBase();
  const target = await onNumberedBase(t, root, {
    issue: { ...ISSUE, number: 42 },
    saved: newState(42, BASE),
  });

  const report = await target.run();

  expect(await baseHeads(root)).toStrictEqual({ local: head, remote: head });
  expect(report.outcome).toBe('error');
  expect(report.reason ?? '').toMatch(/base|default/i);
  expect(target.prompts).toStrictEqual([]);
});

test('a run that resumes issue 42 under review with base branch 42 in its worktree hands over without moving the local base', async (t) => {
  const { root, head } = await numberedBase();
  const elsewhere = await git(root, 'commit-tree', `${BASE}^{tree}`, '-m', 'before review');
  await git(
    root,
    'worktree',
    'add',
    '-q',
    worktreePath({ owner: 'acme', name: 'tool', root }, 42),
    BASE,
  );
  const target = await onNumberedBase(t, root, {
    issue: { ...ISSUE, number: 42 },
    saved: { ...newState(42, BASE), reviewing: elsewhere },
  });

  const report = await target.run();

  expect(await baseHeads(root)).toStrictEqual({ local: head, remote: head });
  expect(report.outcome).toBe('error');
});

test('a run that drops closed issue 42 with saved work keeps the local and remote base branch 42', async (t) => {
  const { root, head } = await numberedBase();
  const target = await onNumberedBase(t, root, {
    issue: { ...ISSUE, number: 42, closed: true },
    saved: { ...newState(42, BASE), branchHead: head },
  });

  await target.run();

  expect(await baseHeads(root)).toStrictEqual({ local: head, remote: head });
});

test('a run that finishes closing issue 42 keeps the local and remote base branch 42', async (t) => {
  const { root, head } = await numberedBase();
  const target = await onNumberedBase(t, root, {
    issue: { ...ISSUE, number: 42 },
    saved: { ...newState(42, BASE), closing: true, branchHead: head },
  });

  await target.run();

  expect(await baseHeads(root)).toStrictEqual({ local: head, remote: head });
});

test('a run that claims issue 43 in a repository with default branch 42 lands its work on the base from its own branch', async (t) => {
  const { root, other } = await numberedBase();
  const target = await onNumberedBase(t, root, { issue: { ...ISSUE, number: 43 } });

  const { runAgent } = target.context.ports;
  const branches: string[] = [];
  target.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'implementer') {
      branches.push(await git(request.cwd, 'branch', '--show-current'));
    }
    return runAgent(recorder, request);
  };

  const report = await target.run();

  expect(branches).toStrictEqual(['43']);
  expect(report.outcome).toBe('done');
  await git(other, 'fetch', '-q', 'origin');
  const landed = await git(other, 'ls-tree', '--name-only', `origin/${BASE}`);
  expect(landed.split('\n')).toContain('implementer.txt');
  expect(Object.keys(await landedFiles(other))).not.toContain('implementer.txt');
});
