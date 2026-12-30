import { randomUUID } from 'node:crypto';
import type { HuntSeverity } from '../shared/config.mts';
import {
  going,
  isNewer,
  type Progress,
  type Queue,
  QUEUE_SHOWN,
  type RunningIssue,
  type StopPoint,
} from '../shared/protocol.mts';
import { readState } from '../shared/state.mts';
import { packageVersion } from '../shared/version.mts';
import { allOf } from '../shared/text.mts';
import {
  ANSWER_TIMEOUT_MS,
  CLOSED,
  type Connection,
  findWorker,
  SilentWorker,
} from '../shared/worker-client.mts';

export type SwitchName = 'watch' | 'hunt';

const FIELDS = { watch: 'watching', hunt: 'hunting' } as const;

const NO_RUN = 'no run is going in this repository\n';

export const SILENT = 'the next-issue worker did not answer';

function onOffText(on: boolean | undefined): string {
  return on === true ? 'on' : 'off';
}

export function cannotSwitch(what: string): Error {
  return new Error(
    `the worker of the going run is older than next-issue, so it cannot switch ${what}. Stop the run, then start it again`,
  );
}

export function switchInWorker(
  root: string,
  name: SwitchName,
  on: boolean,
  severity?: HuntSeverity,
): Promise<string> {
  return inWorker(root, async (connection) => {
    const olderWorker = isNewer(await packageVersion(), connection.version);
    if (olderWorker && severity !== undefined) {
      throw cannotSwitch('the hunt severity');
    }
    const progress = await switched(connection, root, name, on, olderWorker, severity);
    const state = [
      `watching ${onOffText(progress.watching)}`,
      `hunting ${onOffText(progress.hunting)}`,
      ...(progress.huntSeverity === undefined ? [] : [`hunt severity ${progress.huntSeverity}`]),
    ];
    return `${state.join(', ')}\n`;
  });
}

async function inWorker(
  root: string,
  act: (connection: Connection, progress: Progress) => Promise<string>,
): Promise<string> {
  const connection = await findWorker(root);
  if (connection === undefined) {
    return NO_RUN;
  }
  try {
    const progress = connection.runs[root];
    if (!going(progress)) {
      return NO_RUN;
    }
    return await act(connection, progress!);
  } finally {
    connection.close();
  }
}

export function switched(
  connection: Connection,
  root: string,
  name: SwitchName,
  on: boolean,
  olderWorker = false,
  severity?: HuntSeverity,
): Promise<Progress> {
  const id = randomUUID();
  let sent = false;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(SILENT)), ANSWER_TIMEOUT_MS);
    connection.listen((message) => {
      if (!sent) {
        return;
      }
      const progress = message.type === 'runs' ? message.runs[root] : undefined;
      const answered = olderWorker
        ? progress?.[FIELDS[name]] === on
        : message.type === 'runs' && message.id === id;
      if (progress !== undefined && answered) {
        clearTimeout(timer);
        resolve(progress);
      } else if (message.type === 'error' && message.id === id) {
        clearTimeout(timer);
        reject(new Error(message.message));
      }
    });
    void connection.closed.then(() => {
      clearTimeout(timer);
      reject(new Error(CLOSED));
    });
    connection.send({ type: name, root, on, id, ...(severity === undefined ? {} : { severity }) });
    sent = true;
  });
}

export async function runGoing(root: string): Promise<boolean> {
  const connection = await findWorker(root).catch((error: unknown) => {
    if (error instanceof SilentWorker) {
      return undefined;
    }
    throw error;
  });
  if (connection === undefined) {
    return false;
  }
  connection.close();
  return going(connection.runs[root]);
}

export function stopInWorker(root: string, force: boolean): Promise<string> {
  return inWorker(root, async (connection, progress) => {
    if (!force && progress.status === 'stopping' && progress.upgrade === undefined) {
      return 'the run is stopping already\n';
    }
    const reply = await stopReply(connection, root, force ? 'force' : 'issue');
    if (!force) {
      return `${stopText(progress, reply)}\n`;
    }
    const lines = [forceText(progress, reply), ...(await unwatchedLines(root, progress))];
    return `${lines.join('\n')}\n`;
  });
}

function forceText(progress: Progress, reply: StopReply | undefined): string {
  if (reply === 'ended') {
    return stopText(progress, reply);
  }
  const ending = progress.upgrade === undefined ? '' : ' and not start again';
  const when =
    reply?.after === 'now'
      ? `the run stops now${ending}, without waiting for running tool calls`
      : `the run stops${ending} once its running tool calls finish, or after 60 seconds; run \`stop --force\` again to skip the wait`;
  return `${when}; uncommitted agent edits can be lost`;
}

async function unwatchedLines(root: string, progress: Progress): Promise<string[]> {
  const issues: string[] = [];
  for (const { issue } of progress.issues) {
    const state = await readState({ root }, issue);
    if (
      state !== undefined &&
      state.closing !== true &&
      ((state.landed ?? []).length > 0 ||
        state.pushing !== undefined ||
        state.reverting !== undefined ||
        state.reverted !== undefined)
    ) {
      issues.push(`#${issue}`);
    }
  }
  return issues.length === 0
    ? []
    : [`warning: nobody watches the landed commit of ${allOf(issues)} until the next \`start\``];
}

type StopReply = { waiting: boolean; hunting: boolean; after?: StopPoint } | 'ended';

function stopReply(
  connection: Connection,
  root: string,
  after: StopPoint,
): Promise<StopReply | undefined> {
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(undefined), ANSWER_TIMEOUT_MS);
    connection.listen((message) => {
      if (message.type === 'stopping' && message.id === id) {
        clearTimeout(timer);
        resolve(message);
      } else if (message.type === 'end' && message.root === root) {
        clearTimeout(timer);
        resolve('ended');
      } else if (message.type === 'error' && message.id === id) {
        clearTimeout(timer);
        reject(new Error(message.message));
      }
    });
    void connection.closed.then(() => {
      clearTimeout(timer);
      resolve('ended');
    });
    connection.send({ type: 'stop', root, after, id });
  });
}

function stopText(progress: Progress, reply: StopReply | undefined): string {
  const upgrading = progress.upgrade !== undefined;
  const ending = upgrading ? ' and not start again' : '';
  if (reply === 'ended') {
    return upgrading ? 'the run stopped and will not start again' : 'the run stopped';
  }
  if (reply === undefined) {
    return `the run will stop after its current issues${ending}`;
  }
  const waits = progress.issues.map(({ issue }) => `#${issue}`);
  if (reply.hunting) {
    waits.push('its current hunt');
  }
  if (waits.length > 0) {
    return `the run will stop after ${allOf(waits)}${ending}`;
  }
  const state = reply.waiting ? 'the run stopped' : 'the run is stopping';
  return upgrading ? `${state} and will not start again` : state;
}

export async function statusInWorker(root: string): Promise<string> {
  const version = await packageVersion();
  const connection = await findWorker(root, version);
  if (connection === undefined) {
    return NO_RUN;
  }
  try {
    const progress = connection.runs[root];
    if (progress === undefined || !going(progress)) {
      return NO_RUN;
    }
    const mayUpgrade =
      progress.watching !== false &&
      (progress.status === 'running' ||
        (progress.upgrade !== undefined && isNewer(version, progress.upgrade.to)));
    const latest =
      isNewer(version, connection.version) && mayUpgrade
        ? await updatedAfterHello(connection, root, progress)
        : progress;
    return statusText(version, connection.version, latest);
  } finally {
    connection.close();
  }
}

function updatedAfterHello(
  connection: Connection,
  root: string,
  progress: Progress,
): Promise<Progress> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (latest: Progress): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(latest);
    };
    const timer = setTimeout(() => finish(progress), ANSWER_TIMEOUT_MS);
    connection.listen((message) => {
      if (message.type === 'runs' && message.runs[root] !== undefined) {
        finish(message.runs[root]);
      }
    });
    void connection.closed.then(() => finish(progress));
  });
}

export function statusText(
  clientVersion: string,
  workerVersion: string,
  progress: Progress,
): string {
  const run = runLines(progress).map((line) =>
    line === 'state: stop scheduled' && progress.cancellable === true
      ? `${line} (run start to cancel)`
      : line,
  );
  const lines = [`client: ${clientVersion}`, `worker: ${workerVersion}`, ...run];
  return `${lines.join('\n')}\n`;
}

export function runLines(progress: Progress): string[] {
  const hunting = onOffText(progress.hunting);
  let state: string = progress.status;
  if (progress.status === 'stopping') {
    state = progress.upgrade === undefined ? 'stop scheduled' : 'upgrade scheduled';
  }
  const lines = [
    ...(progress.cli === undefined ? [] : [`cli: ${progress.cli}`]),
    ...(progress.nextCli === undefined ? [] : [`next cli: ${progress.nextCli}`]),
    ...modelLine(progress),
    `state: ${state}`,
    `watching: ${onOffText(progress.watching)}`,
    `hunting: ${progress.hunt === true ? `${hunting} (hunting now)` : hunting}`,
    ...(progress.huntSeverity === undefined ? [] : [`hunt severity: ${progress.huntSeverity}`]),
  ];
  if (progress.upgrade !== undefined) {
    lines.push(`upgrade: stopping for ${progress.upgrade.to}`);
  }
  if (progress.waiting !== undefined && progress.waiting.length > 0) {
    lines.push(`waiting for a person: ${progress.waiting.map((issue) => `#${issue}`).join(', ')}`);
  }
  lines.push(...queueLine('ready to resume', progress.ready));
  lines.push(...queueLine('pending', progress.pending));
  lines.push(...queueLine('blocked', progress.blocked));
  if (progress.issues.length === 0) {
    lines.push(`issues: ${idleText(progress)}`);
  } else {
    lines.push('issues:', ...progress.issues.map((issue) => `  ${issueLine(issue)}`));
  }
  return lines;
}

function modelLine({ cli, model }: Progress): string[] {
  if (model === undefined) {
    return [];
  }
  const prefix = `${cli}:`;
  return [`model: ${model.startsWith(prefix) ? model.slice(prefix.length) : model}`];
}

function queueLine(name: string, queue: Queue | undefined): string[] {
  if (queue === undefined || queue.issues.length === 0) {
    return [];
  }
  const named = queue.issues.length > QUEUE_SHOWN ? QUEUE_SHOWN - 1 : QUEUE_SHOWN;
  const shown = queue.issues.slice(0, named).map(({ issue, blockedBy }) => {
    const blockers = blockedBy?.length ? ` (by ${blockedBy.join(', ')})` : '';
    return `#${issue}${blockers}`;
  });
  const left = queue.issues.length - shown.length;
  if (left > 0) {
    shown.push(`${left}${queue.hitLimit ? '+' : ''} more`);
  }
  return [`${name}: ${shown.join(', ')}`];
}

function idleText(progress: Progress): string {
  if (progress.status !== 'running') {
    return 'none';
  }
  const minutes =
    progress.nextLook === undefined
      ? 0
      : Math.ceil((Date.parse(progress.nextLook) - Date.now()) / 60_000);
  if (minutes > 0) {
    return `none, next look in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}`;
  }
  return progress.looking === true || progress.nextLook !== undefined
    ? 'none, looking for one'
    : 'none';
}

function issueLine({ issue, step, round }: RunningIssue): string {
  const roundText = round === undefined ? '' : ` (round ${round})`;
  return `#${issue} ${step?.replaceAll('-', ' ') ?? 'starting'}${roundText}`;
}
