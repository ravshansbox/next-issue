import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { expect, test, vi, type TestContext } from 'vitest';
import { readTextIfPresent } from '../src/shared/files.mts';
import type { Comment } from '../src/shared/github.mts';
import { commentThread, harness, type Harness, ISSUE, type Plan, result } from './harness.mts';

vi.mock('../src/shared/files.mts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/files.mts')>();
  return { ...actual, readTextIfPresent: vi.fn(actual.readTextIfPresent) };
});

const PLAN_FILE = /[^\s`'"]*\/\.next-issue\/plan-7\.md/;

type Planner = {
  write: (...tasks: string[]) => Promise<void>;
  read: () => Promise<string>;
  shows: (...tasks: string[]) => Promise<void>;
};

type Planning = {
  target: Harness;
  body: () => string;
  thread: ReturnType<typeof commentThread>;
  plans: () => string[];
  tasks: () => string[];
};

async function planning(
  t: TestContext,
  implement: (planner: Planner) => Promise<string | void>,
  {
    publish = () => {},
    earlier = [],
    scripted = {},
  }: { publish?: () => void; earlier?: Comment[]; scripted?: Plan } = {},
): Promise<Planning> {
  const issue = { ...ISSUE, body: 'Please add it.' };
  const target = await harness(t, { ...scripted, issue });
  let body = issue.body;
  target.context.ports.issueEditors = async () => ({
    title: issue.title,
    body,
    editors: { body: 'maintainer', title: 'maintainer' },
  });
  target.context.ports.editIssueBody = async (_repo, _number, edited) => {
    body = edited;
  };
  const thread = commentThread(target, earlier);
  const ports = target.context.ports as unknown as {
    commentOnIssue: (repo: unknown, issue: number, body: string) => Promise<unknown>;
    editComment: (repo: unknown, url: string, body: string) => Promise<void>;
  };
  const { commentOnIssue, editComment } = ports;
  ports.commentOnIssue = async (repo, number, text) => {
    if (isPlanComment(text)) {
      publish();
    }
    return commentOnIssue(repo, number, text);
  };
  ports.editComment = async (repo, url, text) => {
    publish();
    await editComment(repo, url, text);
  };
  const plans = (): string[] =>
    thread.comments
      .filter((comment) => comment.author === 'maintainer' && isPlanComment(comment.body))
      .map((comment) => comment.body);
  const tasks = (): string[] => plans().flatMap(planTasks);
  const runAgent = target.context.ports.runAgent;

  target.context.ports.runAgent = async (recorder, request) => {
    if (request.name !== 'implementer') {
      return runAgent(recorder, request);
    }
    const path = PLAN_FILE.exec(request.prompt)?.[0];
    expect(path, 'the implementer prompt names the plan file').toBeDefined();
    const asked = await implement({
      write: async (...written) => {
        await mkdir(dirname(path!), { recursive: true });
        await writeFile(path!, `${written.join('\n')}\n`);
      },
      read: async () => (await readFile(path!, 'utf8')).replace(/^<!--.*-->\n/gm, ''),
      shows: (...expected) =>
        vi.waitFor(() => expect(tasks()).toStrictEqual(expected), {
          timeout: 10_000,
          interval: 20,
        }),
    });
    return result(asked ?? 'commit: feat: add a flag');
  };
  return { target, body: () => body, thread, plans, tasks };
}

function isPlanComment(body: string): boolean {
  return /^### next-issue · Implementer: (working|committed)( · .*)?$/m.test(body.split('\n')[0]!);
}

function planTasks(body: string): string[] {
  return body.match(/^- \[[ x]\] .*$/gm) ?? [];
}

function heading(body: string): string {
  return body.split('\n')[0]!;
}

const WORKING = '### next-issue · Implementer: working';

test(
  'a person following an issue sees one working comment with the plan and each step ticked while the implementer is still working',
  { timeout: 60_000 },
  async (t) => {
    const seen: string[][] = [];
    const { target, body, plans } = await planning(t, async (planner) => {
      await planner.write('- [ ] Parse the flag', '- [ ] Document the flag');
      await planner.shows('- [ ] Parse the flag', '- [ ] Document the flag');
      seen.push(plans().map(heading));
      await planner.write('- [x] Parse the flag', '- [ ] Document the flag');
      await planner.shows('- [x] Parse the flag', '- [ ] Document the flag');
      seen.push(plans().map(heading));
    });
    const report = await target.run();
    expect(report.reason).toBeUndefined();
    expect(seen).toStrictEqual([[WORKING], [WORKING]]);
    expect(body()).toBe('Please add it.');
  },
);

test(
  'a person following an issue sees the same comment change to committed with the checklist, commit, summary and model once the implementation is committed',
  { timeout: 60_000 },
  async (t) => {
    let url: string | undefined;
    const { target, thread, plans } = await planning(t, async (planner) => {
      await planner.write('- [x] Parse the flag', '- [ ] Document the flag');
      await planner.shows('- [x] Parse the flag', '- [ ] Document the flag');
      url = thread.comments.find((comment) => isPlanComment(comment.body))?.url;
      return 'summary: Adds the flag.\ncommit: feat: add a flag';
    });
    const runAgent = target.context.ports.runAgent;
    target.context.ports.runAgent = async (recorder, request) => {
      const answer = await runAgent(recorder, request);
      return request.name === 'implementer'
        ? { ...answer, model: 'opus', thinking: 'high' }
        : answer;
    };
    const report = await target.run();
    expect(report.reason).toBeUndefined();
    expect(plans()).toHaveLength(1);
    const [comment] = plans();
    expect(heading(comment!)).toBe('### next-issue · Implementer: committed · `opus` · `high`');
    expect(comment).toContain('[`1`](https://github.com/acme/tool/commit/1)');
    expect(comment).toContain('Adds the flag.');
    expect(planTasks(comment!)).toStrictEqual(['- [x] Parse the flag', '- [ ] Document the flag']);
    expect(thread.comments.find((entry) => entry.url === url)?.body).toBe(comment);
  },
);

test(
  'a worker taking over an issue keeps the completed steps of its plan comment and revises the rest without adding a second comment',
  { timeout: 60_000 },
  async (t) => {
    let inherited = '';
    const earlier = [
      {
        author: 'maintainer',
        body: `${WORKING}\n\n- [x] Parse the flag\n- [ ] Document the flag`,
      },
    ];
    const { target, plans, tasks } = await planning(
      t,
      async (planner) => {
        inherited = await planner.read();
        await planner.write('- [x] Parse the flag', '- [ ] Test the flag');
        await planner.shows('- [x] Parse the flag', '- [ ] Test the flag');
      },
      { earlier },
    );
    const report = await target.run();
    expect(report.reason).toBeUndefined();
    expect(inherited).toBe('- [x] Parse the flag\n- [ ] Document the flag\n');
    expect(plans()).toHaveLength(1);
    expect(tasks()).toStrictEqual(['- [x] Parse the flag', '- [ ] Test the flag']);
  },
);

test(
  'a person following an issue sees the working comment change to committed with the checklist, commit, summary and model when the worker takes over an implementation that is already committed',
  { timeout: 60_000 },
  async (t) => {
    const earlier = [{ author: 'maintainer', body: `${WORKING}\n\n- [x] Parse the flag` }];
    const { target, plans } = await planning(t, async () => 'summary: Adds the flag.', {
      earlier,
      scripted: { commits: [false], earlier: 'feat: add a flag' },
    });
    const runAgent = target.context.ports.runAgent;
    target.context.ports.runAgent = async (recorder, request) => {
      const answer = await runAgent(recorder, request);
      return request.name === 'implementer' ? { ...answer, model: 'opus' } : answer;
    };
    const report = await target.run();
    expect(report.reason).toBeUndefined();
    expect(plans()).toHaveLength(1);
    const [comment] = plans();
    expect(heading(comment!)).toBe('### next-issue · Implementer: committed · `opus`');
    expect(comment).toContain('[`0`](https://github.com/acme/tool/commit/0)');
    expect(comment).toContain('Adds the flag.');
    expect(planTasks(comment!)).toStrictEqual(['- [x] Parse the flag']);
  },
);

test(
  'a person following an issue sees unpublished steps in the committed comment when the worker takes over an implementation that is already committed',
  { timeout: 60_000 },
  async (t) => {
    let refusals = 1;
    const earlier = [
      {
        author: 'maintainer',
        body: '### next-issue · Implementer: committed\n\n- [ ] Parse the flag',
      },
    ];
    const { target, plans, tasks } = await planning(
      t,
      async (planner) => {
        await planner.write('- [x] Parse the flag');
      },
      {
        earlier,
        scripted: { commits: [false], earlier: 'feat: add a flag' },
        publish: () => {
          if (refusals > 0) {
            refusals -= 1;
            throw new Error('gh: HTTP 500');
          }
        },
      },
    );
    const report = await target.run();
    expect(report.reason).toBeUndefined();
    expect(plans()).toHaveLength(1);
    expect(heading(plans()[0]!)).toBe('### next-issue · Implementer: committed');
    expect(tasks()).toStrictEqual(['- [x] Parse the flag']);
  },
);

test(
  'a person without write access who posts a look-alike plan comment sees the worker leave it alone and publish its own',
  { timeout: 60_000 },
  async (t) => {
    const forged = `${WORKING}\n\n- [x] Forged step`;
    let inherited: string | undefined;
    const { target, thread, tasks } = await planning(
      t,
      async (planner) => {
        inherited = await planner.read().catch(() => '');
        await planner.write('- [x] Parse the flag');
      },
      { earlier: [{ author: 'stranger', body: forged }] },
    );
    const report = await target.run();
    expect(report.reason).toBeUndefined();
    expect(inherited).toBe('');
    expect(thread.comments[0]!.body).toBe(forged);
    expect(tasks()).toStrictEqual(['- [x] Parse the flag']);
  },
);

test(
  'a person following an issue still sees a completed step after the implementer rewrites the plan without it',
  { timeout: 60_000 },
  async (t) => {
    const { target, tasks } = await planning(t, async (planner) => {
      await planner.write('- [x] Parse the flag', '- [ ] Document the flag');
      await planner.shows('- [x] Parse the flag', '- [ ] Document the flag');
      await planner.write('- [ ] Test the flag');
    });
    const report = await target.run();
    expect(report.reason).toBeUndefined();
    expect(tasks()).toStrictEqual(['- [x] Parse the flag', '- [ ] Test the flag']);
  },
);

test(
  'a person following an issue sees a ticked step while the implementer works even after GitHub refused one update',
  { timeout: 60_000 },
  async (t) => {
    let failures = 1;
    const { target, plans } = await planning(
      t,
      async (planner) => {
        await planner.write('- [x] Parse the flag');
        await planner.shows('- [x] Parse the flag');
      },
      {
        publish: () => {
          if (failures > 0) {
            failures -= 1;
            throw new Error('gh: HTTP 500');
          }
        },
      },
    );
    const report = await target.run();
    expect(report.reason).toBeUndefined();
    expect(plans()).toHaveLength(1);
  },
);

test(
  'a person following an issue sees one plan comment when GitHub posts it but reports a failure',
  { timeout: 60_000 },
  async (t) => {
    const { target, plans, tasks } = await planning(t, async (planner) => {
      await planner.write('- [ ] Parse the flag');
      await planner.shows('- [ ] Parse the flag');
      await planner.write('- [x] Parse the flag');
      await planner.shows('- [x] Parse the flag');
    });
    const commentOnIssue = target.context.ports.commentOnIssue;
    let lost = true;
    target.context.ports.commentOnIssue = async (repo, number, body) => {
      const posted = await commentOnIssue(repo, number, body);
      if (lost && isPlanComment(body)) {
        lost = false;
        throw new Error('gh: HTTP 502');
      }
      return posted;
    };
    const report = await target.run();
    expect(report.reason).toBeUndefined();
    expect(plans()).toHaveLength(1);
    expect(tasks()).toStrictEqual(['- [x] Parse the flag']);
  },
);

test(
  'a person retrying an issue whose plan could not be published sees the completed step after the next run',
  { timeout: 60_000 },
  async (t) => {
    let down = true;
    const { target, plans, tasks } = await planning(
      t,
      async (planner) => {
        if (down) {
          await planner.write('- [x] Parse the flag');
          throw new Error('the model is gone');
        }
        return undefined;
      },
      {
        publish: () => {
          if (down) {
            throw new Error('gh: HTTP 500');
          }
        },
      },
    );
    await target.run();
    down = false;
    const report = await target.run();
    expect(report.reason).toBeUndefined();
    expect(plans()).toHaveLength(1);
    expect(tasks()).toStrictEqual(['- [x] Parse the flag']);
  },
);

test(
  'a person following an issue sees a step unticked again when the implementer fails briefly and its work is discarded',
  { timeout: 60_000 },
  async (t) => {
    let attempts = 0;
    let inherited = '';
    const { target, plans, tasks } = await planning(t, async (planner) => {
      attempts += 1;
      if (attempts === 1) {
        await planner.write('- [x] Parse the flag', '- [ ] Document the flag');
        await planner.shows('- [x] Parse the flag', '- [ ] Document the flag');
        throw new Error('Request timed out.');
      }
      inherited = await planner.read();
    });
    const report = await target.run();
    expect(report.reason).toBeUndefined();
    expect(inherited).toBe('- [ ] Parse the flag\n- [ ] Document the flag\n');
    expect(plans()).toHaveLength(1);
    expect(tasks()).toStrictEqual(['- [ ] Parse the flag', '- [ ] Document the flag']);
  },
);

test(
  'a person answering the questions of an implementer sees the discarded steps unticked and the same comment updated by the next run',
  { timeout: 60_000 },
  async (t) => {
    let attempts = 0;
    let inherited = '';
    const { target, thread, plans, tasks } = await planning(t, async (planner) => {
      attempts += 1;
      if (attempts === 1) {
        await planner.write('- [x] Parse the flag');
        await planner.shows('- [x] Parse the flag');
        return 'question: Which name?';
      }
      inherited = await planner.read();
      await planner.write('- [x] Parse the flag');
      return undefined;
    });
    await target.run();
    expect(tasks()).toStrictEqual(['- [ ] Parse the flag']);
    thread.add('maintainer', 'Call it --quiet.');
    const report = await target.run();
    expect(report.reason).toBeUndefined();
    expect(inherited).toBe('- [ ] Parse the flag\n');
    expect(plans()).toHaveLength(1);
    expect(tasks()).toStrictEqual(['- [x] Parse the flag']);
  },
);

test(
  'a person retrying an issue after GitHub refused to untick a discarded step sees it unticked after the next run',
  { timeout: 60_000 },
  async (t) => {
    let down = false;
    let attempts = 0;
    let inherited = '';
    const { target, plans, tasks } = await planning(
      t,
      async (planner) => {
        attempts += 1;
        if (attempts === 1) {
          await planner.write('- [x] Parse the flag');
          await planner.shows('- [x] Parse the flag');
          down = true;
          throw new Error('Request timed out.');
        }
        if (attempts === 2) {
          throw new Error('the model is gone');
        }
        inherited = await planner.read();
        return undefined;
      },
      {
        publish: () => {
          if (down) {
            throw new Error('gh: HTTP 500');
          }
        },
      },
    );
    await target.run();
    down = false;
    const report = await target.run();
    expect(report.reason).toBeUndefined();
    expect(inherited).toBe('- [ ] Parse the flag\n');
    expect(plans()).toHaveLength(1);
    expect(tasks()).toStrictEqual(['- [ ] Parse the flag']);
  },
);

test(
  'a person following an issue sees a step ticked while plan updates were failing, even after the implementer drops it',
  { timeout: 60_000 },
  async (t) => {
    let down = true;
    let refusals = 0;
    const { target, plans, tasks } = await planning(
      t,
      async (planner) => {
        await planner.write('- [ ] Parse the flag');
        await vi.waitFor(() => expect(refusals).toBeGreaterThan(0), {
          timeout: 10_000,
          interval: 20,
        });
        vi.mocked(readTextIfPresent).mockClear();
        await planner.write('- [x] Parse the flag');
        await vi.waitFor(
          () =>
            expect(vi.mocked(readTextIfPresent).mock.settledResults).toContainEqual({
              type: 'fulfilled',
              value: expect.stringContaining('- [x] Parse the flag'),
            }),
          { timeout: 10_000, interval: 20 },
        );
        await planner.write('- [ ] Test the flag');
        down = false;
      },
      {
        publish: () => {
          if (down) {
            refusals += 1;
            throw new Error('gh: HTTP 500');
          }
        },
      },
    );
    const report = await target.run();
    expect(report.reason).toBeUndefined();
    expect(plans()).toHaveLength(1);
    expect(tasks()).toStrictEqual(['- [x] Parse the flag', '- [ ] Test the flag']);
  },
);
