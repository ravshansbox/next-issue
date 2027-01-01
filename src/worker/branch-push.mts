import { message } from '../shared/errors.mts';
import { type Run } from './job.mts';
import { writeState } from '../shared/state.mts';

export async function pushBranch(job: Run): Promise<void> {
  const { context, log, branch, state, worktree } = job;
  const { ports } = context;
  const expected = state.branchHead ?? '';
  const head = await ports.revision(worktree);
  const held = (state.landed ?? []).length === 0 ? await heldBack(job) : undefined;
  const push =
    held === undefined
      ? await ports.pushBranch(worktree, context.config.remote, branch, expected)
      : { pushed: false as const, error: held };
  if (!push.pushed) {
    log.event('branch.push-fail', { branch, error: push.error.trim() });
    if (
      expected !== '' &&
      expected !== head &&
      !(await ports.isAncestor(worktree, expected, head))
    ) {
      state.branchRewrite = { from: expected, to: head };
      await writeState(context.repo, state);
    }
    return;
  }
  state.branchHead = head;
  delete state.branchRewrite;
  await writeState(context.repo, state);
}

async function heldBack({ context, issue }: Run): Promise<string | undefined> {
  try {
    const blockers = await context.ports.openBlockers(context.repo, issue.number);
    return blockers.length === 0 ? undefined : `blocked by ${blockers.join(', ')}`;
  } catch (error) {
    return `could not read the blockers: ${message(error)}`;
  }
}
