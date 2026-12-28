import { expect, test } from 'vitest';
import {
  APPROVE,
  changes,
  HARNESS_COMMANDS,
  type Harness,
  harness,
  ISSUE,
  roles,
} from './harness.mts';

function link(sha: string): string {
  return `[\`${sha}\`](https://github.com/acme/tool/commit/${sha})`;
}

const DEFAULT = ' · `default` · `default`';

function carriesHeading(body: string, heading: string): boolean {
  const first = body.split('\n', 1)[0]!;
  return (
    first === `### next-issue · ${heading}` || first.startsWith(`### next-issue · ${heading} · `)
  );
}

function notesHeaded(target: Harness, heading: string): string[] {
  return target.comments.filter((body) => carriesHeading(body, heading));
}

test('a user whose implementer commits gets a comment on the issue with the linked commit and the summary of the implementer', async (t) => {
  const target = await harness(t, {
    implementerText: ['Done.\nsummary: Adds the --quiet flag.\ncommit: feat: add the flag'],
  });
  expect((await target.run()).outcome).toBe('done');
  expect(notesHeaded(target, 'Implementer: committed')).toStrictEqual([
    `### next-issue · Implementer: committed${DEFAULT}\n\n${link('1')}\n\nAdds the --quiet flag.`,
  ]);
});

test('a user whose implementer gives no summary still gets a comment on the issue with the linked commit only', async (t) => {
  const target = await harness(t);
  await target.run();
  expect(notesHeaded(target, 'Implementer: committed')).toStrictEqual([
    `### next-issue · Implementer: committed${DEFAULT}\n\n${link('1')}`,
  ]);
});

test('a user whose implementer writes a long summary gets the summary cut in the comment on the issue', async (t) => {
  const target = await harness(t, {
    implementerText: [`summary: ${'a'.repeat(400)}\ncommit: feat: add the flag`],
  });
  await target.run();
  const [note] = notesHeaded(target, 'Implementer: committed');
  expect(note).toBe(
    `### next-issue · Implementer: committed${DEFAULT}\n\n${link('1')}\n\n${'a'.repeat(299)}…`,
  );
});

test('a user whose fixer commits a fix for review findings gets a comment on the issue with the linked commit and the summary of the fixer', async (t) => {
  const target = await harness(t, {
    verdicts: [changes('Rename it.'), APPROVE],
    fixerText: 'summary: Renames the flag.\ncommit: fix: rename the flag',
  });
  expect((await target.run()).outcome).toBe('done');
  expect(notesHeaded(target, 'Fixer: fixed review')).toStrictEqual([
    `### next-issue · Fixer: fixed review${DEFAULT}\n\n${link('2')}\n\nRenames the flag.`,
  ]);
  const order = target.comments.map((body) => body.split('\n')[0]);
  expect(order.slice(0, 4)).toStrictEqual([
    `### next-issue · Implementer: committed${DEFAULT}`,
    '### next-issue · Review: changes requested',
    `### next-issue · Fixer: fixed review${DEFAULT}`,
    '### next-issue · Review: approved',
  ]);
});

test('a user whose fixer commits a fix for failed checks on the base gets a comment on the issue with the linked commit and the summary of the fixer', async (t) => {
  const target = await harness(t, {
    baseChecks: ['fail'],
    fixerText: 'summary: Fixes the broken test.\ncommit: fix: the test',
  });
  expect((await target.run()).outcome).toBe('done');
  expect(notesHeaded(target, 'Fixer: fixed checks')).toStrictEqual([
    `### next-issue · Fixer: fixed checks${DEFAULT}\n\n${link('3')}\n\nFixes the broken test.`,
  ]);
});

test('a user whose fixer commits a fix for failed local checks gets a comment on the issue with the linked commit and the summary of the fixer', async (t) => {
  const target = await harness(t, {
    config: { commands: { ...HARNESS_COMMANDS, testChanged: 'vitest --changed' } },
    checkCodes: [0, 0, 0, 1],
    fixerText: 'summary: Makes the test pass.\ncommit: fix: make the test pass',
  });
  expect((await target.run()).outcome).toBe('done');
  expect(notesHeaded(target, 'Fixer: fixed local checks')).toStrictEqual([
    `### next-issue · Fixer: fixed local checks${DEFAULT}\n\n${link('3')}\n\nMakes the test pass.`,
  ]);
});

test('a user whose hook fixer commits gets a comment on the issue with the linked commit and the summary of the hook fix after the comment of the implementer', async (t) => {
  const target = await harness(t, {
    commits: ['oxlint: x is never used', true],
    implementerText: ['summary: Adds the flag.\ncommit: feat: add the flag'],
    fixerText: 'summary: Drops the unused x.\ncommit: feat: add the flag',
  });
  expect((await target.run()).outcome).toBe('done');
  expect(target.comments.slice(0, 2)).toStrictEqual([
    `### next-issue · Implementer: committed${DEFAULT}\n\n${link('1')}\n\nAdds the flag.`,
    `### next-issue · Fixer: fixed commit hook${DEFAULT}\n\n${link('1')}\n\nDrops the unused x.`,
  ]);
});

test('a user whose conflict fixer commits gets a comment on the issue with the linked commit and the summary of the fixer', async (t) => {
  const target = await harness(t, {
    merges: [['src/a.ts']],
    fixerText: 'summary: Keeps both changes.\ncommit: chore: merge main',
  });
  expect((await target.run()).outcome).toBe('done');
  expect(notesHeaded(target, 'Fixer: resolved conflict')).toStrictEqual([
    `### next-issue · Fixer: resolved conflict${DEFAULT}\n\n${link('2')}\n\nKeeps both changes.`,
  ]);
});

test('a user whose change lands with passing checks gets a comment on the issue that links every landed commit in order before it is closed', async (t) => {
  const target = await harness(t, {
    baseChecks: ['fail'],
    fixerText: 'commit: fix: the test',
  });
  let closedBefore: number[] | undefined;
  const commentOnIssue = target.context.ports.commentOnIssue;
  target.context.ports.commentOnIssue = async (repo, issue, body) => {
    if (body.includes('Worker: landed')) {
      closedBefore = [...target.closed];
    }
    return commentOnIssue(repo, issue, body);
  };
  expect((await target.run()).outcome).toBe('done');
  expect(target.landed).toStrictEqual(['2', '4']);
  expect(target.comments.at(-1)).toBe(
    `### next-issue · Worker: landed\n\n- ${link('2')}\n- ${link('4')}`,
  );
  expect(closedBefore).toStrictEqual([]);
  expect(target.closed).toStrictEqual([7]);
});

test('a user whose run stops before the landed comment is posted gets it posted once by the next run before the issue is closed', async (t) => {
  const first = await harness(t);
  const commentOnIssue = first.context.ports.commentOnIssue;
  first.context.ports.commentOnIssue = async (repo, issue, body) => {
    if (body.includes('Worker: landed')) {
      first.stopNow();
      throw new Error('The run stopped.');
    }
    return commentOnIssue(repo, issue, body);
  };
  expect((await first.run()).outcome).toBe('stopped');
  expect(notesHeaded(first, 'Worker: landed')).toStrictEqual([]);
  const target = await harness(t, { saved: await first.state(), issue: ISSUE });
  expect((await target.run()).outcome).toBe('done');
  expect(target.comments).toStrictEqual([`### next-issue · Worker: landed\n\n- ${link('2')}`]);
  expect(target.closed).toStrictEqual([7]);
});

test('a user whose comment on a commit fails gets a logged event and the run goes on to land the change', async (t) => {
  const target = await harness(t);
  const commentOnIssue = target.context.ports.commentOnIssue;
  target.context.ports.commentOnIssue = async (repo, issue, body) => {
    if (body.includes('Implementer: committed')) {
      throw new Error('gh: HTTP 502');
    }
    return commentOnIssue(repo, issue, body);
  };
  expect((await target.run()).outcome).toBe('done');
  const failed = target.events.find((record) => record.kind === 'comment.fail');
  expect(failed?.error).toBe('gh: HTTP 502');
  expect(target.landed).toStrictEqual(['2']);
});

function failComment(target: Harness, heading: string, onFail = () => undefined): () => number {
  let attempts = 0;
  const commentOnIssue = target.context.ports.commentOnIssue;
  target.context.ports.commentOnIssue = async (repo, issue, body) => {
    if (carriesHeading(body, heading)) {
      attempts += 1;
      onFail();
      throw new Error('gh: HTTP 502');
    }
    return commentOnIssue(repo, issue, body);
  };
  return () => attempts;
}

function failures(target: Harness): unknown[] {
  return target.events
    .filter((record) => record.kind === 'comment.fail')
    .map((record) => record.error);
}

test('a user whose comment of an approving verdict fails gets a logged event, one attempt to post it and the change landed', async (t) => {
  const target = await harness(t);
  const attempts = failComment(target, 'Review: approved');
  expect((await target.run()).outcome).toBe('done');
  expect(failures(target)).toStrictEqual(['gh: HTTP 502']);
  expect(attempts()).toBe(1);
  expect(target.landed).toStrictEqual(['2']);
  expect(target.closed).toStrictEqual([7]);
});

test('a user whose comment of a verdict with findings fails gets a logged event, one attempt to post it and the findings sent to the fixer', async (t) => {
  const target = await harness(t, { verdicts: [changes('Rename it.'), APPROVE] });
  const attempts = failComment(target, 'Review: changes requested');
  expect((await target.run()).outcome).toBe('done');
  expect(failures(target)).toStrictEqual(['gh: HTTP 502']);
  expect(attempts()).toBe(1);
  expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer', 'fixer', 'reviewer']);
  expect(target.prompts.find((entry) => entry.role === 'fixer')!.prompt).toMatch(/Rename it\./);
});

for (const [kind, reply, heading] of [
  ['disputed', 'unrelated: the name follows the convention', 'Fixer: no change'],
  ['settled', 'resolved: the new test already shows it', 'Fixer: settled with no change'],
] as const) {
  test(`a user whose comment of a ${kind} finding fails gets a logged event, one attempt to post it and the next review round`, async (t) => {
    const target = await harness(t, {
      verdicts: [changes('Rename it.'), APPROVE],
      fixerText: [reply],
    });
    const attempts = failComment(target, heading);
    const report = await target.run();
    expect(report.outcome).toBe('done');
    expect(report.reviewRounds).toBe(2);
    expect(failures(target)).toStrictEqual(['gh: HTTP 502']);
    expect(attempts()).toBe(1);
    expect(roles(target)).toStrictEqual(['qa', 'implementer', 'reviewer', 'fixer', 'reviewer']);
  });
}

test('a user who stops a run now while the comment of an approving verdict goes on the issue gets the issue stopped, and the next run reviews that round again and lands the change', async (t) => {
  const first = await harness(t);
  failComment(first, 'Review: approved', () => {
    first.stopNow();
  });
  expect((await first.run()).outcome).toBe('stopped');
  expect(failures(first)).toStrictEqual([]);
  expect(first.landed).toStrictEqual([]);
  const target = await harness(t, {
    saved: (await first.state())!,
    issue: { ...ISSUE, labels: ['status:in-review'] },
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(report.reviewRounds).toBe(1);
  expect(roles(target)).toStrictEqual(['reviewer']);
});

test('a user who stops a run now while the comment of a disputed finding goes on the issue gets the issue stopped, and the next run starts the next review round without posting it again', async (t) => {
  const first = await harness(t, {
    verdicts: [changes('Rename it.')],
    fixerText: ['unrelated: the name follows the convention'],
  });
  failComment(first, 'Fixer: no change', () => {
    first.stopNow();
  });
  expect((await first.run()).outcome).toBe('stopped');
  expect(failures(first)).toStrictEqual([]);
  const target = await harness(t, {
    saved: (await first.state())!,
    issue: { ...ISSUE, labels: ['status:in-review'] },
  });
  const report = await target.run();
  expect(report.outcome).toBe('done');
  expect(report.reviewRounds).toBe(2);
  expect(roles(target)).toStrictEqual(['reviewer']);
  expect(notesHeaded(target, 'Fixer: no change')).toStrictEqual([]);
});
