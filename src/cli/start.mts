import { randomUUID } from 'node:crypto';
import { givenStartFlags } from '../shared/args.mts';
import { going, isNewer, type Progress } from '../shared/protocol.mts';
import { packageVersion } from '../shared/version.mts';
import {
  ANSWER_TIMEOUT_MS,
  CLOSED,
  type Connection,
  reachWorker,
  startedRun,
} from '../shared/worker-client.mts';
import { cannotSwitch, SILENT, statusText, switched } from './switch-run.mts';

const REFUSED_GOING = [
  'a run is going in this repository already',
  'the worker is restarting, try again soon',
];

const STARTED =
  'the run started in the worker; follow it with `npx -y next-issue@latest logs` and stop it with `npx -y next-issue@latest stop`\n';

export async function startInWorker(
  root: string,
  argv: string[],
  cancelStop = false,
): Promise<string> {
  const version = await packageVersion();
  const given = givenStartFlags(argv);
  const connection = await reachWorker(root, version);
  try {
    const progress = connection.runs[root];
    if (going(progress)) {
      const olderWorker = isNewer(version, connection.version);
      const claimCli = progress!.nextCli ?? progress!.cli;
      if (olderWorker && given.cli !== undefined && given.cli !== claimCli) {
        throw cannotSwitch('the CLI');
      }
      if (olderWorker && given.huntSeverity !== undefined) {
        throw cannotSwitch('the hunt severity');
      }
      const join = await joined(connection, root, argv, progress!, cancelStop);
      if (join.joined) {
        const cancelled =
          cancelStop && progress!.cancellable === true ? 'the scheduled stop was cancelled\n' : '';
        return `a run is going already\n${cancelled}${statusText(version, connection.version, join.progress)}`;
      }
      if (!olderWorker || !REFUSED_GOING.includes(join.refusal)) {
        throw new Error(join.refusal);
      }
      let latest = join.progress;
      if (given.watch !== undefined) {
        latest = await switched(connection, root, 'watch', given.watch, true);
      }
      if (given.hunt !== undefined) {
        latest = await switched(connection, root, 'hunt', given.hunt, true);
      }
      return `a run is going already\n${statusText(version, connection.version, latest)}`;
    }
    const id = randomUUID();
    const accepted = startedRun(connection, root, id, !isNewer(version, connection.version));
    connection.send({ type: 'start', root, args: argv, cancelStop, id });
    const joinedRun = await accepted;
    return joinedRun === undefined
      ? STARTED
      : `a run is going already\n${statusText(version, connection.version, joinedRun)}`;
  } finally {
    connection.close();
  }
}

type Join =
  | { joined: true; progress: Progress }
  | { joined: false; progress: Progress; refusal: string };

function joined(
  connection: Connection,
  root: string,
  argv: string[],
  known: Progress,
  cancelStop: boolean,
): Promise<Join> {
  const id = randomUUID();
  let latest = known;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(SILENT)), ANSWER_TIMEOUT_MS);
    const settle = (join: Join): void => {
      clearTimeout(timer);
      resolve(join);
    };
    connection.listen((message) => {
      if (message.type === 'runs' && message.runs[root] !== undefined) {
        latest = message.runs[root];
        if (message.id === id) {
          settle({ joined: true, progress: latest });
        }
      } else if (
        message.type === 'error' &&
        message.root === root &&
        (message.id === id || message.id === undefined)
      ) {
        settle({ joined: false, progress: latest, refusal: message.message });
      }
    });
    void connection.closed.then(() => {
      clearTimeout(timer);
      reject(new Error(CLOSED));
    });
    connection.send({ type: 'start', root, args: argv, cancelStop, id });
  });
}
