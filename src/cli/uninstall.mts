import { lstat, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { CONFIG_FILE } from '../shared/config-fields.mts';
import { unlessMissing } from '../shared/files.mts';
import { lockHolder } from '../shared/lock.mts';
import { findWorker } from '../shared/worker-client.mts';
import { workerPaths } from '../shared/worker-paths.mts';
import { removeExclusions } from './ignore.mts';
import { uninstallSkills } from './skills.mts';

async function refuseRun(root: string): Promise<void> {
  const { lockPath, socketPath } = workerPaths(root);
  const worker = (await unlessMissing(() => lstat(socketPath))) && (await findWorker(root));
  if (worker === undefined) {
    if ((await lockHolder(lockPath)) !== undefined) {
      throw new Error(
        'cannot uninstall: the worker holds the repository lock but is not answering',
      );
    }
    return;
  }
  const status = worker.runs[root]?.status;
  worker.close();
  if (status === 'running' || status === 'stopping') {
    throw new Error(`cannot uninstall: the run is ${status}; stop it and wait for it to end`);
  }
}

async function confirmConfigRemoval(): Promise<boolean> {
  if (process.stdin.isTTY !== true) {
    return false;
  }
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const lines = prompt[Symbol.asyncIterator]();
    prompt.setPrompt(`Delete ${CONFIG_FILE}? (y/N) `);
    prompt.prompt();
    const answer = await lines.next();
    return answer.done !== true && ['y', 'yes'].includes(answer.value.trim().toLowerCase());
  } finally {
    prompt.close();
  }
}

async function configRemoval(path: string): Promise<string | undefined> {
  const directory = await unlessMissing(() => lstat(dirname(path)));
  if (directory !== undefined && !directory.isDirectory()) {
    return `kept ${CONFIG_FILE}: its parent is not a directory`;
  }
  const file = await unlessMissing(() => lstat(path));
  if (file === undefined) {
    return `${CONFIG_FILE} is absent`;
  }
  if (!file.isFile()) {
    return `kept ${CONFIG_FILE}: not a regular file`;
  }
  return (await confirmConfigRemoval()) ? undefined : `kept ${CONFIG_FILE}: removal not confirmed`;
}

export async function uninstall(
  root: string,
  report: (note: string) => Promise<void>,
): Promise<void> {
  await refuseRun(root);
  const config = join(root, CONFIG_FILE);
  const kept = await configRemoval(config);
  await refuseRun(root);
  if (kept === undefined) {
    await rm(config, { force: true });
  }
  await report(kept ?? `removed ${CONFIG_FILE}`);
  for (const note of await uninstallSkills(root)) {
    await report(note);
  }
  for (const note of await removeExclusions(root)) {
    await report(note);
  }
}
