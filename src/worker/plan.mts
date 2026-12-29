import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { evenWhenStopped } from '../shared/children.mts';
import { message } from '../shared/errors.mts';
import { readTextIfPresent } from '../shared/files.mts';
import type { Comment } from '../shared/github.mts';
import { planPath } from '../shared/state.mts';
import { agentHeading, COMMENT_CUT, fitComment, paragraphs } from '../shared/text.mts';
import {
  discardedTasks,
  retainedTasks,
  savedPlan,
  taskLines,
  untickedTasks,
  withoutDiscarded,
} from './issue-format.mts';
import { commentOrLog, type Run } from './job.mts';

const PLAN_POLL_MS = 1_000;
const PLAN_RETRY_POLLS = 60;
const WORKING = agentHeading('Implementer', 'working');
const COMMITTED = agentHeading('Implementer', 'committed');

export async function trackingPlan<Result>(job: Run, work: () => Promise<Result>): Promise<Result> {
  const { context, issue, log } = job;
  const path = planPath(context.repo, issue.number);
  const readPlan = async (): Promise<string> => (await readTextIfPresent(path)) ?? '';
  const readTasks = async (): Promise<string> => taskLines(await readPlan());
  const saved = await readPlan();
  let published: string | undefined;
  try {
    published = commentTasks(await planComment(job));
  } catch (error) {
    log.event('plan.comment-failed', { error: message(error) });
  }
  let synced = published ?? discardedTasks(saved);
  const writeTasks = async (tasks: string): Promise<void> => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `${savedPlan(tasks, synced)}\n`);
  };
  let started = mergedTasks(published ?? '', saved);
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
      const comment = await planComment(job);
      if (published === undefined) {
        published = commentTasks(comment);
        const inherited = withoutDiscarded(published, saved);
        started = retainedTasks(inherited, started);
        progress = retainedTasks(inherited, progress);
        synced = published;
      }
      const next = progress;
      await publishComment(job, comment, fitComment(paragraphs([WORKING, next]), COMMENT_CUT));
      synced = next;
      delay = 1;
    } catch (error) {
      log.event('plan.comment-failed', { error: message(error) });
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

export async function commentImplementation(
  job: Run,
  heading: string,
  details: () => Promise<string[]>,
): Promise<void> {
  const path = planPath(job.context.repo, job.issue.number);
  let comment: Comment | undefined;
  await commentOrLog(
    job,
    heading,
    async () => {
      comment = await planComment(job);
      const saved = (await readTextIfPresent(path)) ?? '';
      return paragraphs([heading, ...(await details()), mergedTasks(commentTasks(comment), saved)]);
    },
    async (text) => {
      await publishComment(job, comment, text);
      await rm(path, { force: true });
    },
  );
}

export async function lacksCommittedComment(job: Run): Promise<boolean> {
  const { context, issue, log } = job;
  try {
    if ((await readTextIfPresent(planPath(context.repo, issue.number))) !== undefined) {
      return true;
    }
    return (await planComment(job))?.body.startsWith(WORKING) === true;
  } catch (error) {
    log.event('plan.comment-failed', { error: message(error) });
    return true;
  }
}

async function planComment(job: Run): Promise<Comment | undefined> {
  const { context, issue } = job;
  const { repo, ports } = context;
  const comments = await ports.threadComments(repo, issue.number);
  for (const comment of comments.toReversed()) {
    const [heading] = comment.body.split(/\r?\n/);
    const planned = [WORKING, COMMITTED].some(
      (known) => heading === known || heading!.startsWith(`${known} · `),
    );
    if (planned && comment.url !== undefined && (await ports.canWrite(repo, comment.author))) {
      return comment;
    }
  }
  return undefined;
}

async function publishComment(job: Run, comment: Comment | undefined, body: string): Promise<void> {
  const { context, issue } = job;
  const { repo, ports } = context;
  if (comment === undefined) {
    await ports.commentOnIssue(repo, issue.number, body);
  } else {
    await ports.editComment(repo, comment.url!, body);
  }
}

function commentTasks(comment: Comment | undefined): string {
  return taskLines(comment?.body ?? '');
}

function mergedTasks(published: string, saved: string): string {
  const unpublished = taskLines(saved);
  return unpublished === ''
    ? published
    : retainedTasks(withoutDiscarded(published, saved), unpublished);
}
