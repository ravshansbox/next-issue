import { CONFIG_FILE } from './config-fields.mts';
import {
  type Cli,
  CLIS,
  type ConfigChange,
  HUNT_SEVERITIES,
  type HuntSeverity,
} from './config.mts';
import { oneOf } from './text.mts';

type Command =
  | 'start'
  | 'init'
  | 'uninstall'
  | 'clean'
  | 'serve'
  | 'stop'
  | 'status'
  | 'logs'
  | 'watch'
  | 'hunt'
  | 'get'
  | 'set'
  | 'workers'
  | 'context'
  | 'create-issue'
  | 'hand-over'
  | 'daemon';

export type Args = {
  command?: Command;
  help: boolean;
  version: boolean;
  watch: boolean;
  hunt: boolean;
  yes?: boolean;
  force?: boolean;
  cli?: Cli;
  huntSeverity?: HuntSeverity;
  on?: boolean;
  live?: boolean;
  severity?: HuntSeverity;
  key?: string;
  change?: ConfigChange;
  global?: boolean;
  showOrigin?: boolean;
};

type Switch = 'help' | 'version';

type RunFlag = 'watch' | 'hunt';

const SWITCHES = new Map<string, Switch>([
  ['--help', 'help'],
  ['--version', 'version'],
]);

const RUN_FLAGS = new Map<string, RunFlag>([
  ['--watch', 'watch'],
  ['--hunt', 'hunt'],
]);

const COMMANDS: Command[] = [
  'start',
  'init',
  'uninstall',
  'clean',
  'serve',
  'stop',
  'status',
  'logs',
  'watch',
  'hunt',
  'get',
  'set',
  'workers',
  'context',
  'create-issue',
  'hand-over',
  'daemon',
];

const GLOBAL_FLAGS = ['-g', '--global'];

const CHANGE_FLAGS = new Map<string, 'null' | 'default'>([
  ['--null', 'null'],
  ['--default', 'default'],
]);

const LIST_FLAGS = new Map<string, 'append' | 'remove'>([
  ['--append', 'append'],
  ['--remove', 'remove'],
]);

export const USAGE = `npx -y next-issue@latest <command> [options]

  start             start a run: claim issues, fix them and push them to the base branch
    --watch on|off  on: read the issues again after each pass; off: do one pass and end (default on)
    --hunt on|off   hunt the repository for bugs and file issues alongside the issues, needs watching (default off)
    --cli pi|claude|codex
                    run the agents with pi, Claude Code or Codex CLI for this run (default: cli in ${CONFIG_FILE}, else in ~/.config/next-issue/config.json, else the first of pi, claude and codex on PATH)
    --hunt-severity high|medium|low
                    file only hunt findings of this severity or higher for this run (default: huntSeverity in ${CONFIG_FILE})
  watch on|off      switch watching of the going run; off also turns hunting off
  hunt on|off [--severity high|medium|low]
                    switch hunting of the going run; on also turns watching on; --severity changes the hunt severity of the run
  init              set up the repository: write ${CONFIG_FILE}, add .next-issue/, .worktrees/ and the next-issue skill folders to info/exclude and install the skills
  uninstall         remove repository setup and ask before deleting ${CONFIG_FILE}
  clean             list the leftovers of closed issues, ask once and delete them
    --yes           delete without asking
  stop              stop the going run after its current issues
    --force         wait up to 60 seconds for running tool calls, then stop the agents; give it again to skip the wait; uncommitted agent edits can be lost
  status            show the going run, its worker, its waiting, ready to resume, pending, blocked and running issues
    --watch         keep the status on screen, redrawn every second, also between runs; Ctrl+C exits
  logs              show the latest run log and follow it
  workers           show the workers of all your repositories, with their runs and running issues; works outside a repository
  context           print the repository, host, remote, main worktree root and effective labels as JSON
  create-issue      create one issue or a split from a JSON plan on standard input, set status and label, then start a run
  hand-over         list, read and answer hand-overs from JSON on standard input
  get [key]         print the value of a config key, such as labels.ready, or the whole config with the global preferences and defaults filled in
    -g, --global    print only what ~/.config/next-issue/config.json holds; works outside a repository
    --show-origin   print each effective setting with its source: repository, global, built-in or auto-detected; does not go with --global
  set <key> <value>|--null|--default|--append <value>|--remove <value>
                    change one key of ${CONFIG_FILE}: a value, null (models.* only), --default to remove it, or add or remove a value of a list
    -g, --global    change ~/.config/next-issue/config.json instead, creating it if missing; works outside a repository and refuses repository-only keys

  --help            show this text
  --version         show the next-issue version
`;

export function parseArgs(argv: string[]): Args {
  const { args, flag, runFlag, changeFlag, changes } = readArgs(argv);
  if (args.help || args.version) {
    return args;
  }
  if (args.command === undefined && flag !== undefined) {
    throw new Error(
      'no command given: use `npx -y next-issue@latest start` to start a run, or see `npx -y next-issue@latest --help`',
    );
  }
  if (args.command !== undefined && args.command !== 'start' && runFlag !== undefined) {
    throw new Error(`\`${args.command}\` does not take \`${runFlag}\`: it belongs to \`start\``);
  }
  if (args.severity !== undefined && (args.command !== 'hunt' || args.on !== true)) {
    const command = [args.command, ...(args.on === undefined ? [] : [args.on ? 'on' : 'off'])];
    throw new Error(
      `\`${command.join(' ')}\` does not take \`--severity\`: it belongs to \`hunt on\``,
    );
  }
  if (args.yes === true && args.command !== undefined && args.command !== 'clean') {
    throw new Error(`\`${args.command}\` does not take \`--yes\`: it belongs to \`clean\``);
  }
  if (args.command !== undefined && args.command !== 'set' && changeFlag !== undefined) {
    throw new Error(`\`${args.command}\` does not take \`${changeFlag}\`: it belongs to \`set\``);
  }
  if (args.global === true && args.showOrigin === true) {
    throw new Error('`--show-origin` does not go with `--global`');
  }
  if (args.command === 'set') {
    if (args.key === undefined) {
      throw new Error('`set` takes a key');
    }
    if (changes.length !== 1) {
      throw new Error(
        '`set` takes exactly one of a value, `--null`, `--default`, `--append <value>` and `--remove <value>`',
      );
    }
    args.change = changes[0];
  }
  if ((args.command === 'watch' || args.command === 'hunt') && args.on === undefined) {
    throw new Error(`\`${args.command}\` takes \`on\` or \`off\``);
  }
  return args;
}

function onOffValue(name: string, value: string | undefined): boolean {
  if (value !== 'on' && value !== 'off') {
    throw new Error(`\`${name}\` takes \`on\` or \`off\``);
  }
  return value === 'on';
}

function cliValue(value: string | undefined): Cli {
  const found = CLIS.find((cli) => cli === value);
  if (found === undefined) {
    throw new Error(`\`--cli\` takes ${oneOf(CLIS.map((cli) => `\`${cli}\``))}`);
  }
  return found;
}

function severityValue(name: string, value: string | undefined): HuntSeverity {
  const found = HUNT_SEVERITIES.find((severity) => severity === value);
  if (found === undefined) {
    throw new Error(
      `\`${name}\` takes ${oneOf(HUNT_SEVERITIES.map((severity) => `\`${severity}\``))}`,
    );
  }
  return found;
}

type RunFlags = Partial<Record<RunFlag, boolean>> & { cli?: Cli; huntSeverity?: HuntSeverity };

function readArgs(passed: string[]): {
  args: Args;
  flag?: string;
  runFlag?: string;
  changeFlag?: string;
  changes: ConfigChange[];
  given: RunFlags;
} {
  const leadingSwitch = passed[0] === '--help' || passed[0] === '--version' ? passed[0] : undefined;
  const argv = leadingSwitch === undefined ? passed : [...passed.slice(1), leadingSwitch];
  const args: Args = {
    help: false,
    version: false,
    watch: true,
    hunt: false,
  };
  const given: RunFlags = {};
  let flag: string | undefined;
  let runFlag: string | undefined;
  let changeFlag: string | undefined;
  const changes: ConfigChange[] = [];
  let position = 0;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if ((index !== 0 || arg.startsWith('-')) && arg !== '--help' && arg !== '--version') {
      flag ??= arg;
    }
    if ((args.command === 'get' || args.command === 'set') && GLOBAL_FLAGS.includes(arg)) {
      args.global = true;
      continue;
    }
    if (args.command === 'get' && arg === '--show-origin') {
      args.showOrigin = true;
      continue;
    }
    if (position === 0 && !arg.startsWith('-')) {
      args.command = command(arg);
    } else if (
      position === 1 &&
      (args.command === 'watch' || args.command === 'hunt') &&
      !arg.startsWith('-')
    ) {
      args.on = onOffValue(args.command, arg);
    } else if (
      position === 1 &&
      (args.command === 'get' || args.command === 'set') &&
      !arg.startsWith('-')
    ) {
      args.key = arg;
    } else if (position === 2 && args.command === 'set' && !arg.startsWith('--')) {
      changes.push({ kind: 'value', value: arg });
    } else if (CHANGE_FLAGS.has(arg)) {
      changeFlag ??= arg;
      changes.push({ kind: CHANGE_FLAGS.get(arg)! });
    } else if (LIST_FLAGS.has(arg)) {
      changeFlag ??= arg;
      index += 1;
      if (argv[index] === undefined) {
        throw new Error(`\`${arg}\` takes a value`);
      }
      changes.push({ kind: LIST_FLAGS.get(arg)!, value: argv[index]! });
    } else if (SWITCHES.has(arg)) {
      args[SWITCHES.get(arg)!] = true;
    } else if (args.command === 'status' && arg === '--watch') {
      args.live = true;
    } else if (args.command === 'stop' && arg === '--force') {
      args.force = true;
    } else if (arg === '--yes') {
      args.yes = true;
    } else if (arg === '--cli') {
      runFlag ??= arg;
      index += 1;
      given.cli = cliValue(argv[index]);
    } else if (arg === '--hunt-severity') {
      runFlag ??= arg;
      index += 1;
      given.huntSeverity = severityValue(arg, argv[index]);
    } else if (arg === '--severity') {
      index += 1;
      args.severity = severityValue(arg, argv[index]);
    } else if (RUN_FLAGS.has(arg)) {
      runFlag ??= arg;
      index += 1;
      given[RUN_FLAGS.get(arg)!] = onOffValue(arg, argv[index]);
    } else {
      throw new Error(`Unknown argument: \`${arg}\``);
    }
    position += 1;
  }
  if (given.hunt === true && given.watch === false) {
    throw new Error('hunting needs watching: `--hunt on` does not go with `--watch off`');
  }
  args.watch = given.watch ?? true;
  args.hunt = given.hunt ?? false;
  if (given.cli !== undefined) {
    args.cli = given.cli;
  }
  if (given.huntSeverity !== undefined) {
    args.huntSeverity = given.huntSeverity;
  }
  return { args, flag, runFlag, changeFlag, changes, given };
}

function command(arg: string): Command {
  const found = COMMANDS.find((name) => name === arg);
  if (found === undefined) {
    throw new Error(`Unknown command: \`${arg}\``);
  }
  return found;
}

const OUTPUT_ONLY: Switch[] = ['help', 'version'];

function readStartArgs(argv: string[]): { args: Args; given: RunFlags } {
  const { args, given, changeFlag } = readArgs(argv);
  if (args.command !== undefined) {
    throw new Error(`\`start\` does not take \`${args.command}\``);
  }
  if (changeFlag !== undefined) {
    throw new Error(`\`start\` does not take \`${changeFlag}\``);
  }
  if (args.yes === true) {
    throw new Error('`start` does not take `--yes`: it belongs to `clean`');
  }
  if (args.severity !== undefined) {
    throw new Error('`start` does not take `--severity`: it belongs to `hunt on`');
  }
  const refused = OUTPUT_ONLY.find((name) => args[name]);
  if (refused !== undefined) {
    throw new Error(`\`start\` does not take \`--${refused}\``);
  }
  return { args: { ...args, command: 'start' }, given };
}

export function parseStartArgs(argv: string[]): Args {
  return readStartArgs(argv).args;
}

export function givenStartFlags(argv: string[]): RunFlags {
  return readStartArgs(argv).given;
}
