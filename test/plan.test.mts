import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { expect, test, vi, type TestContext } from 'vitest';
import { readTextIfPresent } from '../src/shared/files.mts';
import { harness, type Harness, ISSUE, result } from './harness.mts';

vi.mock('../src/shared/files.mts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/shared/files.mts')>();
  return { ...actual, readTextIfPresent: vi.fn(actual.readTextIfPresent) };
});

const PLAN_FILE = /[^\s`'"]*\/\.next-issue\/plan-7\.md/;

type Planner = {
  body: () => string;
  personEdits: (edit: (body: string) => string) => void;
  write: (...tasks: string[]) => Promise<void>;
  read: () => Promise<string>;
  shows: (...tasks: string[]) => Promise<void>;
};

async function planning(
  t: TestContext,
  initial: string,
  implement: (planner: Planner) => Promise<string | void>,
  publish: () => void = () => {},
): Promise<{ target: Harness; body: () => string }> {
  const issue = { ...ISSUE, body: initial };
  const target = await harness(t, { issue });
  let body = initial;
  target.context.ports.issueEditors = async () => ({
    title: issue.title,
    body,
    editors: { body: 'maintainer', title: 'maintainer' },
  });
  target.context.ports.editIssueBody = async (_repo, _number, edited) => {
    publish();
    body = edited;
  };
  const runAgent = target.context.ports.runAgent;

  target.context.ports.runAgent = async (recorder, request) => {
    if (request.name !== 'implementer') {
      return runAgent(recorder, request);
    }
    const path = PLAN_FILE.exec(request.prompt)?.[0];
    expect(path, 'the implementer prompt names the plan file').toBeDefined();
    const asked = await implement({
      body: () => body,
      personEdits: (edit) => {
        body = edit(body);
      },
      write: async (...tasks) => {
        await mkdir(dirname(path!), { recursive: true });
        await writeFile(path!, `${tasks.join('\n')}\n`);
      },
      read: async () => (await readFile(path!, 'utf8')).replace(/^<!--.*-->\n/gm, ''),
      shows: (...tasks) =>
        vi.waitFor(() => expect(planTasks(body)).toStrictEqual(tasks), {
          timeout: 10_000,
          interval: 20,
        }),
    });
    return result(asked ?? 'commit: feat: add a flag');
  };
  return { target, body: () => body };
}

function outsideFences(body: string): string {
  return body.replace(/^```[\s\S]*?^```$/gm, '');
}

function planSections(body: string): string[] {
  return outsideFences(body)
    .split(/^(?=## )/m)
    .filter((section) => /^## Plan\s*$/m.test(section));
}

function planTasks(body: string): string[] {
  return (
    planSections(body)
      .join('\n')
      .match(/^- \[[ x]\] .*$/gm) ?? []
  );
}

test(
  'a person following an issue sees the unchecked plan before implementation and each step ticked while the implementer is still working',
  { timeout: 60_000 },
  async (t) => {
    const seen: string[][] = [];
    const { target, body } = await planning(t, 'Please add it.', async (planner) => {
      await planner.write('- [ ] Parse the flag', '- [ ] Document the flag');
      await planner.shows('- [ ] Parse the flag', '- [ ] Document the flag');
      seen.push(planTasks(planner.body()));
      await planner.write('- [x] Parse the flag', '- [ ] Document the flag');
      await planner.shows('- [x] Parse the flag', '- [ ] Document the flag');
      seen.push(planTasks(planner.body()));
    });
    const report = await target.run();
    expect(report.reason).toBeUndefined();
    expect(seen).toStrictEqual([
      ['- [ ] Parse the flag', '- [ ] Document the flag'],
      ['- [x] Parse the flag', '- [ ] Document the flag'],
    ]);
    expect(body()).toContain('Please add it.');
    expect(planSections(body())).toHaveLength(1);
  },
);

test(
  'a worker taking over an issue keeps the completed steps of its plan and revises the rest without adding a second plan',
  { timeout: 60_000 },
  async (t) => {
    let inherited = '';
    const initial = 'Please add it.\n\n## Plan\n\n- [x] Parse the flag\n- [ ] Document the flag';
    const { target, body } = await planning(t, initial, async (planner) => {
      inherited = await planner.read();
      await planner.write('- [x] Parse the flag', '- [ ] Test the flag');
      await planner.shows('- [x] Parse the flag', '- [ ] Test the flag');
    });
    const report = await target.run();
    expect(report.reason).toBeUndefined();
    expect(inherited).toContain('- [x] Parse the flag');
    expect(inherited).toContain('- [ ] Document the flag');
    expect(planSections(body())).toHaveLength(1);
    expect(planTasks(body())).toStrictEqual(['- [x] Parse the flag', '- [ ] Test the flag']);
  },
);

test(
  'a person who edits the issue between plan updates keeps the edit, the acceptance criteria and a fenced example plan',
  { timeout: 60_000 },
  async (t) => {
    const example = '```md\n## Plan\n\n- [ ] Example step\n```';
    const criteria = '## Acceptance criteria\n\n- [ ] The flag works.';
    const initial = `## Problem\n\nPlease add it.\n\n${example}\n\n${criteria}`;
    const { target, body } = await planning(t, initial, async (planner) => {
      await planner.write('- [ ] Parse the flag');
      await planner.shows('- [ ] Parse the flag');
      planner.personEdits(
        (current) =>
          `${current.replace('Please add it.', 'Please add it soon.')}\n\nA note below the plan.`,
      );
      await planner.write('- [x] Parse the flag');
      await planner.shows('- [x] Parse the flag');
    });
    const report = await target.run();
    expect(report.reason).toBeUndefined();
    expect(body()).toContain('Please add it soon.');
    expect(body()).toContain('A note below the plan.');
    expect(body()).toContain(example);
    expect(body()).toContain(criteria);
    expect(planSections(body())).toHaveLength(1);
    expect(planTasks(body())).toStrictEqual(['- [x] Parse the flag']);
  },
);

test(
  'a person who writes notes and indented headings around the plan keeps them when the harness updates the plan',
  { timeout: 60_000 },
  async (t) => {
    const criteria = '  ## Acceptance criteria\n\n- [ ] The flag works.';
    const initial = `## Plan\n\nA note above.\n\n- [x] Parse the flag\n\nA note between.\n\n- [ ] Document the flag\n\n${criteria}`;
    let inherited = '';
    const { target, body } = await planning(t, initial, async (planner) => {
      inherited = await planner.read();
      await planner.write('- [x] Parse the flag', '- [x] Document the flag');
    });
    const report = await target.run();
    expect(report.reason).toBeUndefined();
    expect(inherited).toBe('- [x] Parse the flag\n- [ ] Document the flag\n');
    expect(body()).toContain('A note above.');
    expect(body()).toContain('A note between.');
    expect(body()).toContain(criteria);
    expect(body().match(/Parse the flag/g)).toHaveLength(1);
    expect(body()).toContain('- [x] Document the flag');
  },
);

test(
  'a person following an issue still sees a completed step after the implementer rewrites the plan without it',
  { timeout: 60_000 },
  async (t) => {
    const initial = '## Plan\n\n- [x] Parse the flag\n- [ ] Document the flag';
    const { target, body } = await planning(t, initial, async (planner) => {
      await planner.write('- [ ] Test the flag');
    });
    const report = await target.run();
    expect(report.reason).toBeUndefined();
    expect(planTasks(body())).toStrictEqual(['- [x] Parse the flag', '- [ ] Test the flag']);
  },
);

test(
  'a person following an issue sees a ticked step while the implementer works even after GitHub refused one update',
  { timeout: 60_000 },
  async (t) => {
    let failures = 1;
    const { target } = await planning(
      t,
      'Please add it.',
      async (planner) => {
        await planner.write('- [x] Parse the flag');
        await planner.shows('- [x] Parse the flag');
      },
      () => {
        if (failures > 0) {
          failures -= 1;
          throw new Error('gh: HTTP 500');
        }
      },
    );
    const report = await target.run();
    expect(report.reason).toBeUndefined();
  },
);

test(
  'a person retrying an issue whose plan could not be published sees the completed step after the next run',
  { timeout: 60_000 },
  async (t) => {
    let down = true;
    const { target, body } = await planning(
      t,
      'Please add it.',
      async (planner) => {
        if (down) {
          await planner.write('- [x] Parse the flag');
          throw new Error('the model is gone');
        }
        return undefined;
      },
      () => {
        if (down) {
          throw new Error('gh: HTTP 500');
        }
      },
    );
    await target.run();
    down = false;
    const report = await target.run();
    expect(report.reason).toBeUndefined();
    expect(planTasks(body())).toStrictEqual(['- [x] Parse the flag']);
  },
);

test(
  'a person following an issue sees a step unticked again when the implementer fails briefly and its work is discarded',
  { timeout: 60_000 },
  async (t) => {
    let attempts = 0;
    let inherited = '';
    const { target, body } = await planning(t, 'Please add it.', async (planner) => {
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
    expect(planTasks(body())).toStrictEqual(['- [ ] Parse the flag', '- [ ] Document the flag']);
  },
);

test(
  'a person answering the questions of an implementer sees the steps of its discarded work unticked',
  { timeout: 60_000 },
  async (t) => {
    const { target, body } = await planning(t, 'Please add it.', async (planner) => {
      await planner.write('- [x] Parse the flag');
      await planner.shows('- [x] Parse the flag');
      return 'question: Which name?';
    });
    await target.run();
    expect(planTasks(body())).toStrictEqual(['- [ ] Parse the flag']);
  },
);

test(
  'a person retrying an issue after GitHub refused to untick a discarded step sees it unticked after the next run',
  { timeout: 60_000 },
  async (t) => {
    let down = false;
    let attempts = 0;
    let inherited = '';
    const { target, body } = await planning(
      t,
      'Please add it.',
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
      () => {
        if (down) {
          throw new Error('gh: HTTP 500');
        }
      },
    );
    await target.run();
    down = false;
    const report = await target.run();
    expect(report.reason).toBeUndefined();
    expect(inherited).toBe('- [ ] Parse the flag\n');
    expect(planTasks(body())).toStrictEqual(['- [ ] Parse the flag']);
  },
);

test(
  'a person following an issue keeps the indented example under the plan heading when the harness updates the plan',
  { timeout: 60_000 },
  async (t) => {
    const example = 'Example:\n\n    - [ ] Example step';
    const initial = `## Plan\n\n${example}\n\n- [ ] Parse the flag`;
    let inherited = '';
    const { target, body } = await planning(t, initial, async (planner) => {
      inherited = await planner.read();
      await planner.write('- [x] Parse the flag');
    });
    const report = await target.run();
    expect(report.reason).toBeUndefined();
    expect(inherited).toBe('- [ ] Parse the flag\n');
    expect(body()).toContain(example);
    expect(body()).toContain('- [x] Parse the flag');
  },
);

test(
  'a person following an issue sees a step ticked while plan updates were held back, even after the implementer drops it',
  { timeout: 60_000 },
  async (t) => {
    let editor = 'maintainer';
    let refusals = 0;
    const { target, body } = await planning(t, 'Please add it.', async (planner) => {
      editor = 'stranger';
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
      editor = 'maintainer';
    });
    const issueEditors = target.context.ports.issueEditors;
    target.context.ports.issueEditors = async (repo, number) => {
      const current = await issueEditors(repo, number);
      if (editor !== 'maintainer') {
        refusals += 1;
      }
      return { ...current, editors: { ...current.editors, body: editor } };
    };
    const report = await target.run();
    expect(report.reason).toBeUndefined();
    expect(planTasks(body())).toStrictEqual(['- [x] Parse the flag', '- [ ] Test the flag']);
  },
);
