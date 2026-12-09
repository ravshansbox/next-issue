import { AsyncLocalStorage } from 'node:async_hooks';
import { setCommandObserver, succeeded } from '../shared/exec.mts';
import type { Recorder } from '../shared/observe.mts';

const commandRecorder = new AsyncLocalStorage<Recorder>();

setCommandObserver((record) => {
  const recorder = commandRecorder.getStore();
  const fields = {
    cmd: `${record.command} ${record.args.join(' ')}`,
    code: record.code,
    ms: record.ms,
    stderr: record.stderr.length > 0 ? record.stderr : undefined,
    timedOut: record.timedOut ? true : undefined,
  };
  if (succeeded(record) || record.answered) {
    recorder?.record('command', fields);
  } else {
    recorder?.event('command.fail', fields);
  }
});

export function recordCommands<T>(recorder: Recorder, work: () => Promise<T>): Promise<T> {
  return commandRecorder.run(recorder, work);
}
