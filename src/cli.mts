#!/usr/bin/env node
import { parseArgs, USAGE } from './shared/args.mts';
import {
  COMMAND_NAMES,
  configValueText,
  globalValueText,
  loadConfig,
  moveOldConfig,
  rejectOldConfig,
  setCommands,
  setConfigValue,
  setGlobalConfigValue,
  writeDefaultConfig,
} from './shared/config.mts';
import { OLD_CONFIG_FILE } from './shared/config-fields.mts';
import { message } from './shared/errors.mts';
import { detectRepo, repoRoot } from './shared/git.mts';
import { currentRepo } from './shared/github.mts';
import { allOf } from './shared/text.mts';
import { ensureExcluded, excludeFile, removeIgnored, SETUP_EXCLUSIONS } from './cli/ignore.mts';
import { followLog, newestRunLog } from './cli/logs.mts';
import { daemon } from './worker/daemon.mts';
import { serve } from './worker/serve.mts';
import { workersText } from './cli/workers.mts';
import { startInWorker } from './cli/start.mts';
import { watchStatus } from './cli/watch-status.mts';
import { STATE_DIR } from './shared/state.mts';
import { packageVersion } from './shared/version.mts';
import { runGoing, statusInWorker, stopInWorker, switchInWorker } from './cli/switch-run.mts';
import { askInit } from './cli/init-questions.mts';
import { installSkills, refreshSkills, untrackSkills } from './cli/skills.mts';
import { uninstall } from './cli/uninstall.mts';
import { clean } from './cli/clean.mts';
import { contextText } from './cli/context.mts';
import { createIssueText } from './cli/create-issue.mts';
import { handOverText } from './cli/hand-over.mts';

function write(stream: NodeJS.WriteStream, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(text, (error) => (error ? reject(error) : resolve()));
  });
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv);
  if (args.help) {
    await write(process.stdout, USAGE);
    return 0;
  }
  if (args.version) {
    await write(process.stdout, `${await packageVersion()}\n`);
    return 0;
  }
  if (args.command === undefined) {
    await write(process.stderr, USAGE);
    return 1;
  }
  if (args.command === 'workers') {
    await write(process.stdout, await workersText());
    return 0;
  }
  if (args.command === 'daemon') {
    return daemon();
  }
  if (args.global === true) {
    if (args.command === 'set') {
      await setGlobalConfigValue(args.key!, args.change!);
    } else {
      await write(process.stdout, await globalValueText(args.key));
    }
    return 0;
  }
  const root = await repoRoot(process.cwd());
  if (args.command === 'init') {
    return init(root);
  }
  if (args.command === 'uninstall') {
    await uninstall(root, (note) => write(process.stdout, `${note}\n`));
    return 0;
  }
  await rejectOldConfig(root);
  if (args.command === 'context') {
    await write(process.stdout, await contextText(root));
    return 0;
  }
  if (args.command === 'create-issue') {
    await write(process.stdout, await createIssueText(root));
    return 0;
  }
  if (args.command === 'hand-over') {
    await write(process.stdout, await handOverText(root));
    return 0;
  }
  if (args.command === 'stop') {
    await write(process.stdout, await stopInWorker(root, args.force === true));
    return 0;
  }
  if (args.command === 'status') {
    if (args.live === true) {
      return watchStatus(root, (text) => write(process.stdout, text));
    }
    await write(process.stdout, await statusInWorker(root));
    return 0;
  }
  if (args.command === 'watch' || args.command === 'hunt') {
    await write(process.stdout, await switchInWorker(root, args.command, args.on!, args.severity));
    return 0;
  }
  if (args.command === 'get') {
    await write(process.stdout, await configValueText(root, args.key, args));
    return 0;
  }
  if (args.command === 'set') {
    await setConfigValue(root, args.key!, args.change!);
    if (await runGoing(root)) {
      await write(
        process.stdout,
        'a run is going: the change applies during the run, except remote and keepRunDays, which apply from the next run\n',
      );
    }
    return 0;
  }
  if (args.command === 'logs') {
    return logs(root);
  }
  const config = await loadConfig(root);
  const { remote } = config;
  await excludeStateDirectories(root, process.stderr);
  if (args.command === 'start') {
    await detectRepo(root, remote);
  }
  if (args.command === 'clean') {
    const repo = await currentRepo(await detectRepo(root, remote));
    return clean(repo, config, args.yes === true, (note) => write(process.stdout, `${note}\n`));
  }
  if (args.command === 'serve') {
    return serve(root, undefined, undefined, {
      command: process.execPath,
      args: [...process.execArgv, process.argv[1]!, 'daemon'],
    });
  }
  for (const note of [...(await untrackSkills(root)), ...(await refreshSkills(root))]) {
    await write(process.stderr, `${note}\n`);
  }
  await write(process.stderr, await startInWorker(root, argv.slice(1), true));
  return 0;
}

async function logs(root: string): Promise<number> {
  const file = await newestRunLog(root);
  if (file === undefined) {
    await write(process.stderr, `no run log in ${STATE_DIR}/runs\n`);
    return 1;
  }
  const tail = process.stdout.isTTY ? Math.max(1, (process.stdout.rows || 24) - 1) : undefined;
  return followLog(root, file, { tail }, (text) => write(process.stdout, text));
}

async function init(root: string): Promise<number> {
  const commands = await askInit(root);
  const moved = await moveOldConfig(root);
  if (moved === undefined) {
    await write(process.stdout, `wrote ${await writeDefaultConfig(root, commands)}\n`);
  } else {
    await setCommands(moved, commands);
    await write(process.stdout, `moved ${OLD_CONFIG_FILE} to ${moved}\n`);
  }
  await loadConfig(root, { allowMissingCommands: true, skipGlobal: true });
  await excludeStateDirectories(root, process.stdout);
  for (const note of await installSkills(root)) {
    await write(process.stdout, `${note}\n`);
  }
  const missing = COMMAND_NAMES.filter((name) => commands[name] === undefined);
  if (missing.length > 0) {
    await write(
      process.stdout,
      `\`start\` needs the ${missing.length === 1 ? 'command' : 'commands'} ${allOf(missing)}: set each with \`npx -y next-issue@latest set commands.<name> <value>\`\n`,
    );
    await write(
      process.stdout,
      'to add the missing tools, run the set-up-repository skill in your agent\n',
    );
  }
  return 0;
}

async function excludeStateDirectories(root: string, stream: NodeJS.WriteStream): Promise<void> {
  const exclude = await excludeFile(root);
  for (const entry of SETUP_EXCLUSIONS) {
    if (await ensureExcluded(exclude, entry)) {
      await write(stream, `added ${entry} to ${exclude}\n`);
    }
  }
  for (const entry of await removeIgnored(root, [`${STATE_DIR}/`])) {
    await write(stream, `removed ${entry} from .gitignore\n`);
  }
}

main().then(
  (code) => process.exit(code),
  async (error: unknown) => {
    await write(process.stderr, `${message(error)}\n`);
    process.exit(1);
  },
);
