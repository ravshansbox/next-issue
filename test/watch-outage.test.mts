import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { setRetrySleep } from '../src/shared/gh.mts';
import { type Issue, openBlockers, viewIssue } from '../src/shared/github.mts';
import { pendingIssues } from '../src/worker/pending.mts';
import { processIssue } from '../src/worker/pipeline.mts';
import { watchIssues } from '../src/worker/watch.mts';
import { fakeClock } from './fake-clock.mts';
import { DENIED, installGh } from './fake-gh.mts';
import { type Harness, harness, ISSUE, roles } from './harness.mts';
import { tempDir } from './temp-dir.mts';

const OUTAGE = 'gh failed with code 1: error connecting to api.github.com';

function connection(target: Harness) {
  const { ports } = target.context;
  const github = { online: true };
  const needsGitHub = <Args extends unknown[], Result>(
    call: (...args: Args) => Promise<Result>,
  ) => {
    return async (...args: Args): Promise<Result> => {
      if (!github.online) {
        throw new Error(OUTAGE);
      }
      return call(...args);
    };
  };
  ports.commentOnIssue = needsGitHub(ports.commentOnIssue);
  ports.threadComments = needsGitHub(ports.threadComments);
  ports.viewIssue = needsGitHub(ports.viewIssue);
  ports.setLabel = needsGitHub(ports.setLabel);
  ports.openIssues = needsGitHub(async (): Promise<Issue[]> =>
    target.closed.length === 0 ? [ISSUE] : [],
  );
  return github;
}

async function watchPasses(
  target: Harness,
  betweenPasses: (waits: number) => void | Promise<void> = () => undefined,
) {
  const { context } = target;
  let waits = 0;
  await watchIssues({
    issues: () => pendingIssues(context),
    process: (issue, slot) => processIssue(context, issue, slot),
    stop: () => false,
    wait: async () => {
      waits += 1;
      await betweenPasses(waits);
      return waits < 4;
    },
    passEnd: async () => undefined,
    unreadable: (error) => context.recorder.event('issues.unreadable', { error: String(error) }),
    unavailable: () => undefined,
    agentCalls: () => context.availableAgentCalls,
  });
}

function implementerFails(target: Harness, error: string, drop: () => void = () => undefined) {
  const { ports } = target.context;
  const runAgent = ports.runAgent;
  let failed = false;
  ports.runAgent = async (recorder, request) => {
    const result = await runAgent(recorder, request);
    if (request.name === 'implementer' && !failed) {
      failed = true;
      drop();
      throw new Error(error);
    }
    return result;
  };
}

function outcome(target: Harness) {
  return {
    closed: target.closed,
    label: target.labels.at(-1)?.label,
    roles: roles(target),
  };
}

function kinds(target: Harness) {
  return target.events.map((record) => record.kind);
}

test.for([
  {
    read: 'blocker read',
    githubError: 'Internal Server Error (HTTP 500)',
    command: '"api "*"/issues/7/dependencies/blocked_by "*',
    response: '[]',
    ports: { openBlockers },
  },
  {
    read: 'blocker read',
    githubError: 'Service Unavailable (HTTP 503)',
    command: '"api "*"/issues/7/dependencies/blocked_by "*',
    response: '[]',
    ports: { openBlockers },
  },
  {
    read: 'fresh issue read',
    githubError: 'Service Unavailable (HTTP 503)',
    command: '"issue view 7 "*',
    ports: { viewIssue },
    response: JSON.stringify({
      ...ISSUE,
      labels: ISSUE.labels.map((name) => ({ name })),
      state: 'OPEN',
    }),
  },
])(
  'a user whose watching run gets $githubError during the $read sees the same run close the issue after recovery',
  async ({ command, githubError, response, ports }, t) => {
    const target = await harness(t);
    connection(target);
    const directory = await tempDir();
    const recovered = join(directory, 'recovered');
    setRetrySleep(fakeClock().sleep);
    t.onTestFinished(() => setRetrySleep());
    await installGh(
      t,
      directory,
      `case "$*" in
  ${command})
    if [ ! -e '${recovered}' ]; then
      echo 'gh: ${githubError}' >&2
      exit 1
    fi
    printf '%s\\n' '${response}' ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`,
    );
    Object.assign(target.context.ports, ports);

    await watchPasses(target, async (waits) => {
      if (waits === 1) {
        expect(target.events).toContainEqual(
          expect.objectContaining({
            kind: 'issue.error',
            issue: 7,
            error: expect.stringContaining(githubError),
          }),
        );
        expect(kinds(target)).not.toContain('issue.start');
        await writeFile(recovered, '');
      }
    });

    expect(target.closed).toEqual([7]);
  },
);

test('a user whose watching run is denied access to a ready issue’s blockers sees one error and no claim on later passes', async (t) => {
  const target = await harness(t);
  connection(target);
  target.context.ports.openBlockers = async () => {
    throw new Error(`gh failed with code 1: ${DENIED}`);
  };

  await watchPasses(target);

  expect(target.events.filter((record) => record.kind === 'issue.error')).toEqual([
    expect.objectContaining({ issue: 7, error: expect.stringContaining(DENIED) }),
  ]);
  expect(kinds(target)).not.toContain('issue.start');
});

test('a user of a watching run whose GitHub connection drops while an issue is worked on sees the run finish that issue once the connection is back', async (t) => {
  const target = await harness(t);
  const github = connection(target);
  const { ports } = target.context;
  const runAgent = ports.runAgent;
  ports.runAgent = async (recorder, request) => {
    const result = await runAgent(recorder, request);
    if (request.name === 'implementer') {
      github.online = false;
    }
    return result;
  };

  await watchPasses(target, () => {
    github.online = true;
  });

  expect(kinds(target)).toContain('hand-over.error');
  expect(kinds(target)).toContain('issues.unreadable');
  expect(outcome(target)).toMatchObject({ closed: [7], label: 'status:done' });
});

test('a user of a watching run whose agent fails while GitHub cannot be reached sees a later pass of the run finish that issue', async (t) => {
  const target = await harness(t);
  const github = connection(target);
  implementerFails(target, 'The agent crashed.', () => {
    github.online = false;
  });

  await watchPasses(target, () => {
    github.online = true;
  });

  expect(kinds(target)).toContain('hand-over.error');
  expect(outcome(target)).toMatchObject({ closed: [7], label: 'status:done' });
});

test('a user of a watching run sees an issue tried only once when its agent reports a network fault and GitHub refuses the hand-over for another reason', async (t) => {
  const target = await harness(t);
  connection(target);
  implementerFails(target, OUTAGE);
  const { ports } = target.context;
  const { setLabel } = ports;
  ports.setLabel = async (repo, number, label, remove) => {
    if (label === 'status:needs-human') {
      throw new Error('gh failed with code 1: HTTP 422: Validation Failed');
    }
    return setLabel(repo, number, label, remove);
  };

  await watchPasses(target);

  expect(kinds(target)).toContain('hand-over.error');
  expect(outcome(target)).toMatchObject({ closed: [], roles: ['qa', 'implementer'] });
});

test('a user of a watching run whose GitHub connection drops before a reverted change is handed over sees a later pass of the run finish the issue', async (t) => {
  const target = await harness(t, { config: { maxCiFixes: 0 }, baseChecks: ['fail'] });
  const github = connection(target);
  const { ports } = target.context;
  const { revertOnBase } = ports;
  ports.revertOnBase = async (...args) => {
    const result = await revertOnBase(...args);
    github.online = false;
    return result;
  };

  await watchPasses(target, () => {
    github.online = true;
  });

  expect(kinds(target)).toContain('hand-over.error');
  expect(target.reverts.map((entry) => entry.shas)).toStrictEqual([['2']]);
  expect(outcome(target)).toMatchObject({ closed: [7], label: 'status:done' });
});
