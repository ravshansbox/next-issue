import { succeeded } from '../shared/exec.mts';
import { ghRun } from '../shared/gh.mts';
import type { Repo } from '../shared/git.mts';
import { joinFilled } from '../shared/text.mts';

export async function runLogs(
  repo: Repo,
  failed: Array<{ heading: string; view: string[] | undefined; wholeLog?: boolean }>,
  maxChars: number,
): Promise<string> {
  const withLog = failed.filter(({ view }) => view !== undefined).length;
  const share = Math.max(1, Math.floor(maxChars / Math.max(1, withLog)));
  const parts: string[] = [];
  for (const { heading, view, wholeLog } of failed) {
    parts.push(heading);
    if (view === undefined) {
      continue;
    }
    parts.push(await runLog(repo, view, wholeLog ? '--log' : '--log-failed', share));
  }
  return parts.join('\n\n');
}

async function runLog(repo: Repo, view: string[], flag: string, share: number): Promise<string> {
  const logs = await ghRun(repo, ['run', 'view', ...view, flag], { tailChars: share });
  if (succeeded(logs)) {
    return logs.stdout;
  }
  const reason = joinFilled(
    [`The log read failed with code ${logs.code}.`, logs.stderr.trim()],
    ' ',
  );
  return joinFilled([logs.stdout.trim(), reason], '\n');
}
