import { AsyncLocalStorage } from 'node:async_hooks';
import type { Config } from '../shared/config.mts';
import { minutesToMs } from '../shared/durations.mts';
import { message } from '../shared/errors.mts';
import { withDefaultTimeout } from '../shared/exec.mts';
import type { Recorder } from './observe.mts';
import type { Hunter } from './watch.mts';

export type LiveConfig = {
  current: () => Config;
  latest: () => Config;
  reread: () => Promise<void>;
  hold: <T>(work: () => Promise<T>) => Promise<T>;
};

export function liveConfig(
  initial: Config,
  load: () => Promise<Config>,
  recorder: Recorder,
): LiveConfig {
  const held = new AsyncLocalStorage<Config>();
  let latest = initial;
  let invalid: string | undefined;
  return {
    current: () => held.getStore() ?? latest,
    latest: () => latest,
    reread: async () => {
      try {
        const previous = latest;
        latest = { ...(await load()), remote: initial.remote };
        invalid = undefined;
        if (
          latest.cli !== previous.cli ||
          latest.huntSeverity !== previous.huntSeverity ||
          latest.models.default !== previous.models.default
        ) {
          recorder.event('config.reload', {
            cli: latest.cli,
            model: latest.models.default,
            huntSeverity: latest.huntSeverity,
          });
        }
      } catch (error) {
        if (message(error) !== invalid) {
          invalid = message(error);
          recorder.event('config.invalid', {
            note: 'the run keeps the last valid config',
            error: invalid,
          });
        }
      }
    },
    hold: (work) => {
      const config = latest;
      return held.run(config, () =>
        withDefaultTimeout(minutesToMs(config.commandTimeoutMinutes), work),
      );
    },
  };
}

export function liveHunter(hunter: Hunter, live: LiveConfig): Hunter {
  return {
    get cap() {
      return hunter.cap;
    },
    ready: async (running, failed) => {
      await live.reread();
      return live.hold(() => hunter.ready(running, failed));
    },
    hunt: (count) => live.hold(() => hunter.hunt(count)),
    wait: hunter.wait,
  };
}
