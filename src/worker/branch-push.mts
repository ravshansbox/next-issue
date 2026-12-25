import { type Run } from './job.mts';
import { writeState } from '../shared/state.mts';

export async function pushBranch(job: Run): Promise<void> {
  const { context, log, branch, state, worktree } = job;
  const { ports } = context;
  const expected = state.branchHead ?? '';
  const head = await ports.revision(worktree);
  const push = await ports.pushBranch(worktree, context.config.remote, branch, expected);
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
