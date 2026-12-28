import { escalateAndFinish } from './handover.mts';
import type { Finished, Run } from './job.mts';
import { heldOnBase, unsettledNote } from './unsettled.mts';

export async function editBody(
  job: Run,
  edit: (body: string) => string,
): Promise<{ editor: string } | undefined> {
  const { context, issue } = job;
  const { repo, ports } = context;
  let fresh = await ports.issueEditors(repo, issue.number);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (!(await ports.canWrite(repo, fresh.editors.body))) {
      return { editor: fresh.editors.body };
    }
    const latest = await ports.issueEditors(repo, issue.number);
    if (latest.body !== fresh.body || latest.editors.body !== fresh.editors.body) {
      fresh = latest;
      continue;
    }
    await ports.editIssueBody(repo, issue.number, edit(latest.body));
    return undefined;
  }
  throw new Error('The issue body kept changing while editing it.');
}

export async function untrustedEditors(job: Run): Promise<Finished | undefined> {
  const { context, issue, log } = job;
  const { repo, ports } = context;
  const { title, body, editors } = await log.step('editors', {}, () =>
    ports.issueEditors(repo, issue.number),
  );
  const untrusted: Array<{ part: string; login: string }> = [];
  for (const [part, login] of [
    ['title', editors.title],
    ['body', editors.body],
  ] as const) {
    if (!(await ports.canWrite(repo, login))) {
      untrusted.push({ part, login });
    }
  }
  if (untrusted.length === 0) {
    job.issue = { ...issue, title, body };
    return undefined;
  }
  const changed = untrusted
    .map(
      ({ part, login }) =>
        `the ${part} was last changed by @${login}, who has no write access to the repository`,
    )
    .join('; ');
  const parts = untrusted.map(({ part }) => `the ${part}`).join(' and ');
  const held = heldOnBase(job.state, context.base);
  if (held !== '') {
    job.mainBroken = true;
    job.state.halted = true;
  }
  const unsettled = held === '' ? '' : unsettledNote(held, 'This resume stopped');
  return escalateAndFinish(
    job,
    `The worker did not send the issue to an agent: ${changed}. A person with write access can check the issue, then change ${parts} to go on.${unsettled}`,
    'untrusted editor',
  );
}
