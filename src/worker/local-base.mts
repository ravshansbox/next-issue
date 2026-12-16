import type { Run } from './job.mts';
import { oneAtATime } from '../shared/lock.mts';

export type BaseUpdate = 'updated' | 'behind' | 'fetch-failed';

export async function updateLocalBase(job: Run): Promise<BaseUpdate> {
  const { context, log } = job;
  const { repo, ports, config, base } = context;
  try {
    const updated = await oneAtATime(repo.root, () =>
      ports.fastForwardBase(repo, base, config.remote),
    );
    if (updated) {
      return 'updated';
    }
  } catch {
    log.event('base.behind', { base });
    return 'fetch-failed';
  }
  log.event('base.behind', { base });
  return 'behind';
}
