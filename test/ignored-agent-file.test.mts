import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type TestContext, test } from 'vitest';
import type { AgentRequest } from '../src/worker/agents.mts';
import type { Recorder } from '../src/worker/observe.mts';
import { PORTS } from '../src/worker/ports.mts';
import { type IssueState, writeState } from '../src/shared/state.mts';
import { clones, git } from './clones.mts';
import {
  APPROVE,
  changes,
  harness,
  HARNESS_COMMANDS,
  ISSUE,
  type Plan,
  result,
} from './harness.mts';
import { pushBase, remoteMain, useGit, writeFiles } from './real-git.mts';

const IGNORED_FILE_LISTED = /^- lib\//m;

async function realRun(
  t: TestContext,
  ignore: string,
  act: (request: AgentRequest) => Promise<string | undefined>,
  plan: Plan = {},
  commands: Partial<typeof HARNESS_COMMANDS> = {},
) {
  const { repo, other } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  await pushBase(other, { '.gitignore': ignore });
  const target = await harness(t, {
    ...plan,
    root: repo.root,
    config: {
      commands: {
        ...HARNESS_COMMANDS,
        setup: 'true',
        format: 'true',
        typecheck: 'true',
        lint: 'true',
        testChanged: 'test ! -f qa.txt || test -f implementer.txt',
        ...commands,
      },
    },
  });
  useGit(target, (worktree) => writeFiles(worktree, { 'fix.txt': 'fix\n' }));
  const { ports } = target.context;
  const agent = ports.runAgent;
  Object.assign(ports, {
    runSetup: PORTS.runSetup,
    runCheck: PORTS.runCheck,
    runFormat: PORTS.runFormat,
    runAgent: async (recorder: Recorder, request: AgentRequest) => {
      const reply = await act(request);
      const fallback = await agent(recorder, request);
      return reply === undefined ? fallback : result(reply);
    },
  });
  const report = await target.run();
  const landed = await remoteMain(other);
  const files = (await git(other, 'ls-tree', '-r', '--name-only', landed)).split('\n');
  return { report, files };
}

test('a user whose agent adds a module at a path that git ignores gets the module landed with the code that imports it', async (t) => {
  const { report, files } = await realRun(
    t,
    'node_modules/\nlib/\n',
    async (request) => {
      if (request.name === 'implementer') {
        await mkdir(join(request.cwd, 'lib'));
        await writeFile(join(request.cwd, 'lib/parse.mjs'), 'export const parse = Number;\n');
        await writeFile(join(request.cwd, 'main.mjs'), "import './lib/parse.mjs';\n");
      }
      if (request.name === 'fixer') {
        await writeFiles(request.cwd, { '.gitignore': 'node_modules/\n' });
      }
      if (request.name === 'reviewer' && IGNORED_FILE_LISTED.test(request.prompt)) {
        const verdict = changes('Git ignores lib/parse.mjs, so it does not land.');
        return `\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\``;
      }
      return undefined;
    },
    {},
    { typecheck: 'node main.mjs' },
  );

  expect(report.outcome, report.reason).toBe('done');
  expect(files).toEqual(expect.arrayContaining(['main.mjs', 'lib/parse.mjs']));
});

test('a reviewer is told which ignored files the QA agent, implementer and fixer created and that they are not in the commit', async (t) => {
  const reviews: string[] = [];
  const { report, files } = await realRun(
    t,
    'node_modules/\n*.log\n',
    async (request) => {
      if (request.name === 'reviewer') {
        reviews.push(request.prompt);
        return undefined;
      }
      await writeFiles(request.cwd, { [`${request.name}.log`]: 'ignored\n' });
      return request.name === 'qa' ? 'commit: test: cover the flag' : undefined;
    },
    { verdicts: [changes('The flag is missing.'), APPROVE] },
    { setup: 'mkdir -p node_modules && echo dependency > node_modules/dependency.js' },
  );

  expect(report.outcome, report.reason).toBe('done');
  expect(reviews).toHaveLength(2);
  const [first, second] = reviews;
  expect(first).toMatch(/^- qa\.log$/m);
  expect(first).toMatch(/^- implementer\.log$/m);
  expect(first).toMatch(/not in the commit/);
  expect(second).toMatch(/^- fixer\.log$/m);
  expect(second).toMatch(/not in the commit/);
  expect(reviews.join('\n')).not.toMatch(/^- node_modules/m);
  expect(files.filter((name) => name.endsWith('.log'))).toEqual([]);
});

test('a user whose agent leaves a cache in an ignored folder gets the issue done, the cache not landed and the folder listed once for the reviewer', async (t) => {
  const reviews: string[] = [];
  const { report, files } = await realRun(t, 'cache/\n', async (request) => {
    if (request.name === 'implementer') {
      await mkdir(join(request.cwd, 'cache'));
      await writeFiles(join(request.cwd, 'cache'), { first: '1\n', second: '2\n' });
    }
    if (request.name === 'reviewer') {
      reviews.push(request.prompt);
    }
    return undefined;
  });

  expect(report.outcome, report.reason).toBe('done');
  expect(files.filter((name) => name.startsWith('cache/'))).toEqual([]);
  expect(reviews[0]).toMatch(/^- cache\/$/m);
  expect(reviews[0]).not.toMatch(/^- cache\/(first|second)$/m);
});

test('a reviewer gets no list of ignored files when only the setup command created them', async (t) => {
  const reviews: string[] = [];
  const { report } = await realRun(
    t,
    'node_modules/\n',
    async (request) => {
      if (request.name === 'reviewer') {
        reviews.push(request.prompt);
      }
      return undefined;
    },
    {},
    { setup: 'mkdir -p node_modules && echo dependency > node_modules/dependency.js' },
  );

  expect(report.outcome, report.reason).toBe('done');
  expect(reviews[0]).not.toMatch(/^- node_modules/m);
  expect(reviews[0]).not.toMatch(/not in the commit/);
});

const DEPENDENCY_SETUP = 'mkdir -p lib && echo generated > lib/generated.js';

test('a reviewer is told about a module an agent adds to an ignored folder that already held a file of the setup command', async (t) => {
  const reviews: string[] = [];
  const { report } = await realRun(
    t,
    'lib/\n',
    async (request) => {
      if (request.name === 'implementer') {
        await writeFiles(join(request.cwd, 'lib'), { 'parse.mjs': 'export {};\n' });
      }
      if (request.name === 'reviewer') {
        reviews.push(request.prompt);
      }
      return undefined;
    },
    {},
    { setup: DEPENDENCY_SETUP },
  );

  expect(report.outcome, report.reason).toBe('done');
  expect(reviews[0]).toMatch(/^- lib\/parse\.mjs$/m);
  expect(reviews[0]).not.toMatch(/^- lib\/(generated\.js)?$/m);
});

test('a reviewer of an issue that the implementer calls already done is told which ignored files the implementer created', async (t) => {
  const reviews: string[] = [];
  const { report } = await realRun(
    t,
    '*.txt\n',
    async (request) => {
      if (request.name === 'reviewer') {
        reviews.push(request.prompt);
      }
      return undefined;
    },
    { implementerText: ['done: the flag exists'] },
  );

  expect(report.outcome, report.reason).toBe('done');
  expect(reviews[0]).toMatch(/already done/);
  expect(reviews[0]).toMatch(/^- implementer\.txt$/m);
});

test('a user whose run dies while the implementer works gets the reviewer of the next run told about the ignored file it had created', async (t) => {
  const { repo } = await clones();
  await git(repo.root, 'config', 'user.name', 't');
  await git(repo.root, 'config', 'user.email', 't@t');
  await pushBase(repo.root, { '.gitignore': '*.log\n' });
  const first = await harness(t, { root: repo.root });
  useGit(first, async () => {});
  const agent = first.context.ports.runAgent;
  let killed: IssueState | undefined;
  first.context.ports.runAgent = async (recorder, request) => {
    if (request.name !== 'implementer') {
      return agent(recorder, request);
    }
    await writeFiles(request.cwd, { 'parse.log': 'ignored\n' });
    killed = await first.state();
    first.stopNow();
    throw new Error('The run stopped.');
  };
  expect((await first.run()).outcome).toBe('stopped');
  await writeState(first.context.repo, killed!);
  const resumed = await harness(t, {
    root: repo.root,
    issue: { ...ISSUE, labels: ['status:in-progress'] },
  });
  useGit(resumed, async () => {});
  const reviews: string[] = [];
  const next = resumed.context.ports.runAgent;
  resumed.context.ports.runAgent = async (recorder, request) => {
    if (request.name === 'reviewer') {
      reviews.push(request.prompt);
    }
    return next(recorder, request);
  };

  const report = await resumed.run();

  expect(report.outcome, report.reason).toBe('done');
  expect(reviews[0]).toMatch(/^- parse\.log$/m);
});

const REVIEW_PROMPTS: { review: string; plan: Plan }[] = [
  { review: 'the change', plan: {} },
  { review: 'an already done issue', plan: { implementerText: ['done: the flag exists'] } },
];

test.for(REVIEW_PROMPTS)(
  'a reviewer of $review gets a folder that the QA agent created as one line after the implementer adds files to it',
  async ({ plan }, t) => {
    const reviews: string[] = [];
    const { report } = await realRun(
      t,
      'cache/\n',
      async (request) => {
        if (request.name === 'reviewer') {
          reviews.push(request.prompt);
          return undefined;
        }
        await mkdir(join(request.cwd, 'cache'), { recursive: true });
        await writeFiles(join(request.cwd, 'cache'), { [request.name]: 'ignored\n' });
        return request.name === 'qa' ? 'commit: test: cover the flag' : undefined;
      },
      plan,
    );

    expect(report.outcome, report.reason).toBe('done');
    expect(reviews[0]!.match(/^- cache\/.*$/gm)).toEqual(['- cache/']);
  },
);

test.for(REVIEW_PROMPTS)(
  'a reviewer of $review gets a cut list with the number of paths left out when the implementer adds thousands of files to a folder of the setup command',
  async ({ plan }, t) => {
    const added = 3_000;
    const files = Object.fromEntries(
      Array.from({ length: added }, (_value, index) => [
        `module-${String(index).padStart(60, '0')}.mjs`,
        'export {};\n',
      ]),
    );
    const reviews: string[] = [];
    const { report } = await realRun(
      t,
      'lib/\n',
      async (request) => {
        if (request.name === 'implementer') {
          await writeFiles(join(request.cwd, 'lib'), files);
        }
        if (request.name === 'reviewer') {
          reviews.push(request.prompt);
        }
        return undefined;
      },
      plan,
      { setup: DEPENDENCY_SETUP },
    );

    expect(report.outcome, report.reason).toBe('done');
    const listed = reviews[0]!.match(/^- lib\/module-.*$/gm) ?? [];
    expect(listed.length).toBeGreaterThan(0);
    expect(reviews[0]!.length).toBeLessThan(100_000);
    expect(reviews[0]).toMatch(new RegExp(`\\b${added - listed.length}\\b[^\\n]*left out`));
  },
);

test('a reviewer is told about a single module that the implementer adds to one ignored setup folder while it adds thousands of files to another', async (t) => {
  const files = Object.fromEntries(
    Array.from({ length: 300 }, (_value, index) => [`module-${index}.mjs`, 'export {};\n']),
  );
  const reviews: string[] = [];
  const { report } = await realRun(
    t,
    'lib/\nvendor/\n',
    async (request) => {
      if (request.name === 'implementer') {
        await writeFiles(join(request.cwd, 'lib'), files);
        await writeFiles(join(request.cwd, 'vendor'), { 'parse.mjs': 'export {};\n' });
      }
      if (request.name === 'reviewer') {
        reviews.push(request.prompt);
      }
      return undefined;
    },
    {},
    { setup: `${DEPENDENCY_SETUP} && mkdir -p vendor && echo generated > vendor/generated.js` },
  );

  expect(report.outcome, report.reason).toBe('done');
  expect(reviews[0]).toMatch(/^- vendor\/parse\.mjs$/m);
});
