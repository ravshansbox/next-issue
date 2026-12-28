import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { evenWhenStopped } from '../shared/children.mts';
import { message } from '../shared/errors.mts';
import { readTextIfPresent } from '../shared/files.mts';
import { planPath } from '../shared/state.mts';
import { editBody } from './editors.mts';
import {
  planOf,
  retainedTasks,
  savedPlan,
  taskLines,
  untickedTasks,
  withoutDiscarded,
  withPlan,
} from './issue-format.mts';
import type { Run } from './job.mts';

const PLAN_POLL_MS = 1_000;
const PLAN_RETRY_POLLS = 60;

export async function trackingPlan<Result>(job: Run, work: () => Promise<Result>): Promise<Result> {
  const { context, issue, log } = job;
  const path = planPath(context.repo, issue.number);
  const readPlan = async (): Promise<string> => (await readTextIfPresent(path)) ?? '';
  const readTasks = async (): Promise<string> => taskLines(await readPlan());
  const published = planOf(await trustedBody(job));
  let synced = published;
  const writeTasks = async (tasks: string): Promise<void> => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `${savedPlan(tasks, synced)}\n`);
  };
  const saved = await readPlan();
  const unpublished = taskLines(saved);
  const started =
    unpublished === '' ? published : retainedTasks(withoutDiscarded(published, saved), unpublished);
  let progress = started;
  let waiting = 0;
  let delay = 1;
  if (started === '') {
    await rm(path, { force: true });
  } else {
    await writeTasks(started);
  }
  const sync = async (last: boolean): Promise<void> => {
    try {
      const tasks = await readTasks();
      if (tasks !== '') {
        progress = retainedTasks(progress, tasks);
      }
      if (!last && waiting > 0) {
        waiting -= 1;
        return;
      }
      if (progress === synced) {
        return;
      }
      const next = progress;
      const untrusted = await editBody(job, (body) => withPlan(body, next));
      if (untrusted === undefined) {
        synced = next;
        delay = 1;
      } else {
        log.event('plan.body-untrusted', { editor: untrusted.editor });
        waiting = PLAN_RETRY_POLLS;
      }
    } catch (error) {
      log.event('plan.body-failed', { error: message(error) });
      waiting = delay;
      delay = Math.min(delay * 2, PLAN_RETRY_POLLS);
    }
  };
  let running = Promise.resolve();
  const timer = setInterval(() => {
    running = running.then(() => sync(false));
  }, PLAN_POLL_MS);
  job.afterRestore = () => {
    running = running.then(async () => {
      progress = untickedTasks(started, retainedTasks(progress, await readTasks()));
      if (progress !== '') {
        await writeTasks(progress);
      }
    });
    return running;
  };
  try {
    return await work();
  } finally {
    delete job.afterRestore;
    clearInterval(timer);
    await running;
    await evenWhenStopped(async () => {
      await sync(true);
      if (progress === synced) {
        await rm(path, { force: true });
      } else {
        await writeTasks(progress);
      }
    });
  }
}

async function trustedBody(job: Run): Promise<string> {
  const { context, issue, log } = job;
  const { repo, ports } = context;
  try {
    const { body, editors } = await ports.issueEditors(repo, issue.number);
    return (await ports.canWrite(repo, editors.body)) ? body : issue.body;
  } catch (error) {
    log.event('plan.body-failed', { error: message(error) });
    return issue.body;
  }
}
