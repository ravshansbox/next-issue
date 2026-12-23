import { expect, test } from 'vitest';
import { parseArgs, USAGE, parseStartArgs } from '../src/shared/args.mts';

test('a user who runs start with no flags gets a run that watches and does not hunt', () => {
  const args = parseArgs(['start']);
  expect(args.command).toBe('start');
  expect(args.watch).toBe(true);
  expect(args.hunt).toBe(false);
});

test('a user who passes --watch on or off gets a run that watches or does one pass', () => {
  expect(parseArgs(['start', '--watch', 'on']).watch).toBe(true);
  expect(parseArgs(['start', '--watch', 'off']).watch).toBe(false);
});

test('a user who passes --watch or --hunt with no value or another value gets an error that says it takes on or off', () => {
  for (const flag of ['--watch', '--hunt']) {
    for (const rest of [[], ['yes'], ['--help']]) {
      expect(() => parseArgs(['start', flag, ...rest])).toThrow(
        new RegExp(`\`${flag}\` takes \`on\` or \`off\``),
      );
    }
  }
});

test('a user who passes --hunt on with --watch off gets an error that says hunting needs watching', () => {
  for (const argv of [
    ['--hunt', 'on', '--watch', 'off'],
    ['--watch', 'off', '--hunt', 'on'],
  ]) {
    expect(() => parseArgs(['start', ...argv])).toThrow(
      /hunting needs watching: `--hunt on` does not go with `--watch off`/,
    );
  }
});

test('a user who runs watch or hunt with on or off gets that command and value', () => {
  for (const command of ['watch', 'hunt'] as const) {
    expect([parseArgs([command, 'on']).command, parseArgs([command, 'on']).on]).toStrictEqual([
      command,
      true,
    ]);
    expect(parseArgs([command, 'off']).on).toBe(false);
  }
});

test('a user who runs watch or hunt with no value or another value gets an error that says it takes on or off', () => {
  for (const command of ['watch', 'hunt']) {
    for (const rest of [[], ['yes']]) {
      expect(() => parseArgs([command, ...rest])).toThrow(
        new RegExp(`\`${command}\` takes \`on\` or \`off\``),
      );
    }
    expect(() => parseArgs([command, 'on', 'off'])).toThrow(/Unknown argument: `off`/);
  }
});

test('a user who passes start, init, serve, stop, logs, watch or hunt first gets that command, and elsewhere gets an error', () => {
  expect(parseArgs(['start']).command).toBe('start');
  expect(() => parseArgs(['--watch', 'on', 'start'])).toThrow(/Unknown argument: `start`/);
  expect(parseArgs(['stop']).command).toBe('stop');
  expect(parseArgs(['init']).command).toBe('init');
  expect(() => parseArgs(['--watch', 'on', 'init'])).toThrow(/Unknown argument: `init`/);
  expect(() => parseArgs(['run'])).toThrow(/Unknown command: `run`/);
  expect(parseArgs(['serve']).command).toBe('serve');
});

test('a user who passes an unknown option gets the run stopped', () => {
  expect(() => parseArgs(['--nope'])).toThrow(/Unknown argument: `--nope`/);
  expect(() => parseArgs(['--issue', '7'])).toThrow(/Unknown argument: `--issue`/);
});

test('a user who passes --hunt on asks to hunt and keeps watching, and --hunt off turns hunting off', () => {
  const args = parseArgs(['start', '--hunt', 'on']);
  expect(args.hunt).toBe(true);
  expect(args.watch).toBe(true);
  expect(parseArgs(['start', '--hunt', 'off']).hunt).toBe(false);
});

test('a user who passes a flag to serve gets an error that serve does not take it', () => {
  for (const argv of [
    ['--hunt', 'on'],
    ['--watch', 'off'],
  ]) {
    expect(() => parseArgs(['serve', ...argv])).toThrow(
      new RegExp(`\`serve\` does not take \`${argv[0]}\``),
    );
  }
});

test('a user who passes an unknown flag or --help to serve gets the usual result', () => {
  expect(() => parseArgs(['serve', '--unknown'])).toThrow(/Unknown argument: `--unknown`/);
  expect(parseArgs(['serve', '--help']).help).toBe(true);
  expect(parseArgs(['serve', '--help', '--hunt', 'on']).help).toBe(true);
});

test('a user who passes no argument gets no command', () => {
  expect(parseArgs([]).command).toBe(undefined);
});

test('a user who passes a run flag with no command gets an error that says to use npx -y next-issue@latest start', () => {
  for (const argv of [
    ['--watch', 'on'],
    ['--hunt', 'on'],
  ]) {
    expect(() => parseArgs(argv)).toThrow(
      /no command given: use `npx -y next-issue@latest start` to start a run/,
    );
  }
});

test('a user who passes --help with or without start asks for the usage', () => {
  expect(parseArgs(['--help']).help).toBe(true);
  const args = parseArgs(['start', '--help']);
  expect(args.help).toBe(true);
  expect(args.command).toBe('start');
});

test('a user who passes --version with or without start asks for the version', () => {
  expect(parseArgs(['--version']).version).toBe(true);
  const args = parseArgs(['--version', 'start']);
  expect(args.version).toBe(true);
  expect(args.command).toBe('start');
});

test('a user who passes a run flag to another command gets an error that names the flag and says it belongs to start', () => {
  for (const command of ['init', 'stop', 'logs', 'watch', 'hunt']) {
    for (const flag of ['--watch', '--hunt']) {
      expect(() => parseArgs([command, flag, 'on'])).toThrow(
        new RegExp(`^\`${command}\` does not take \`${flag}\`: it belongs to \`start\`$`),
      );
    }
  }
});

test('a user who passes update gets an unknown command error and a usage text that does not list it', () => {
  expect(() => parseArgs(['update'])).toThrow(/Unknown command: `update`/);
  expect(USAGE).not.toMatch(/update/);
});

test('a user who passes --scope to init, with or without a value, gets the unknown argument error and a usage text that does not list it', () => {
  for (const rest of [['user'], ['project'], []]) {
    expect(() => parseArgs(['init', '--scope', ...rest])).toThrow(/Unknown argument: `--scope`/);
  }
  expect(USAGE).not.toMatch(/--scope/);
});

test('a user who passes --force to any command gets the unknown argument error', () => {
  for (const argv of [['init'], ['start'], ['serve'], ['stop'], ['logs'], ['watch', 'on']]) {
    expect(() => parseArgs([...argv, '--force'])).toThrow(/Unknown argument: `--force`/);
  }
  expect(USAGE).not.toMatch(/--force/);
});

test('a user who passes --cli pi, claude or codex to start gets a run with that CLI, and with no --cli gets none', () => {
  expect(parseArgs(['start', '--cli', 'pi']).cli).toBe('pi');
  expect(parseArgs(['start', '--cli', 'claude']).cli).toBe('claude');
  expect(parseArgs(['start', '--cli', 'codex']).cli).toBe('codex');
  expect(parseArgs(['start']).cli).toBe(undefined);
});

test('a user who passes --cli with no value or another value gets an error that says it takes pi, claude or codex', () => {
  for (const argv of [
    ['start', '--cli'],
    ['start', '--cli', 'gemini'],
    ['start', '--cli', 'agy'],
  ]) {
    expect(() => parseArgs(argv)).toThrow(/^`--cli` takes `pi`, `claude` or `codex`$/);
  }
});

test('a user who passes --cli to another command gets an error that says it belongs to start', () => {
  for (const command of ['init', 'serve', 'stop', 'status', 'logs']) {
    expect(() => parseArgs([command, '--cli', 'pi'])).toThrow(
      new RegExp(`^\`${command}\` does not take \`--cli\`: it belongs to \`start\`$`),
    );
  }
});

test('a user who runs get with or without a key gets that command and key', () => {
  expect([parseArgs(['get']).command, parseArgs(['get']).key]).toStrictEqual(['get', undefined]);
  expect(parseArgs(['get', 'labels.ready']).key).toBe('labels.ready');
  expect(() => parseArgs(['get', 'a', 'b'])).toThrow(/Unknown argument: `b`/);
});

test('a user who runs set with a key and one change gets that key and change', () => {
  expect(parseArgs(['set', 'concurrency', '2']).change).toStrictEqual({
    kind: 'value',
    value: '2',
  });
  expect(parseArgs(['set', 'models.default', '--null']).change).toStrictEqual({ kind: 'null' });
  expect(parseArgs(['set', 'concurrency', '--default']).change).toStrictEqual({ kind: 'default' });
  expect(parseArgs(['set', 'ignoredChecks', '--append', 'lint']).change).toStrictEqual({
    kind: 'append',
    value: 'lint',
  });
  expect(parseArgs(['set', 'ignoredChecks', '--remove', 'lint']).change).toStrictEqual({
    kind: 'remove',
    value: 'lint',
  });
  expect(parseArgs(['set', 'concurrency', '2']).key).toBe('concurrency');
});

test('a user who runs set with no change or more than one gets an error that says it takes exactly one', () => {
  for (const rest of [
    [],
    ['2', '--null'],
    ['--null', '--default'],
    ['--append', 'a', '--remove', 'b'],
    ['--append', 'a', '--append', 'b'],
  ]) {
    expect(() => parseArgs(['set', 'concurrency', ...rest])).toThrow(
      /`set` takes exactly one of a value, `--null`, `--default`, `--append <value>` and `--remove <value>`/,
    );
  }
});

test('a user who runs set with no key gets an error that says it takes a key', () => {
  for (const rest of [[], ['--null']]) {
    expect(() => parseArgs(['set', ...rest])).toThrow(/`set` takes a key/);
  }
});

test('a user who passes --append or --remove with no value gets an error that says it takes a value', () => {
  for (const flag of ['--append', '--remove']) {
    expect(() => parseArgs(['set', 'ignoredChecks', flag])).toThrow(
      new RegExp(`\`${flag}\` takes a value`),
    );
  }
});

test('a user who passes --null, --default, --append or --remove to another command gets an error that says it belongs to set', () => {
  for (const command of ['start', 'init', 'serve', 'stop', 'status', 'logs', 'get']) {
    for (const rest of [['--null'], ['--default'], ['--append', 'a'], ['--remove', 'a']]) {
      expect(() => parseArgs([command, ...rest])).toThrow(
        new RegExp(`\`${command}\` does not take \`${rest[0]}\`: it belongs to \`set\``),
      );
    }
  }
});

test('a user who reads the usage sees get and set with their options', () => {
  expect(USAGE).toMatch(/^ {2}get \[key\]/m);
  expect(USAGE).toMatch(
    /^ {2}set <key> <value>\|--null\|--default\|--append <value>\|--remove <value>/m,
  );
});

test('a user who passes --hunt-severity high, medium or low to start gets a run with that severity, and with no --hunt-severity gets none', () => {
  for (const severity of ['high', 'medium', 'low']) {
    expect(parseArgs(['start', '--hunt-severity', severity]).huntSeverity).toBe(severity);
  }
  expect(parseArgs(['start']).huntSeverity).toBe(undefined);
});

test('a user who passes --hunt-severity with no value or another value gets an error that names the flag and says it takes high, medium or low', () => {
  for (const argv of [
    ['start', '--hunt-severity'],
    ['start', '--hunt-severity', 'critical'],
  ]) {
    expect(() => parseArgs(argv)).toThrow(/^`--hunt-severity` takes `high`, `medium` or `low`$/);
  }
});

test('a user who passes --hunt-severity to another command gets an error that says it belongs to start', () => {
  for (const argv of [['init'], ['stop'], ['status'], ['logs'], ['hunt', 'on'], ['watch', 'on']]) {
    expect(() => parseArgs([...argv, '--hunt-severity', 'high'])).toThrow(
      new RegExp(`^\`${argv[0]}\` does not take \`--hunt-severity\`: it belongs to \`start\`$`),
    );
  }
});

test('a user who runs hunt on --severity high, medium or low gets that severity, and hunt on with no --severity gets none', () => {
  for (const severity of ['high', 'medium', 'low']) {
    const args = parseArgs(['hunt', 'on', '--severity', severity]);
    expect(args.command).toBe('hunt');
    expect(args.on).toBe(true);
    expect(args.severity).toBe(severity);
  }
  expect(parseArgs(['hunt', 'on']).severity).toBe(undefined);
});

test('a user who passes --yes to a command other than clean gets an error that says it belongs to clean', () => {
  for (const command of ['start', 'init', 'uninstall', 'stop']) {
    expect(() => parseArgs([command, '--yes'])).toThrow(
      new RegExp(`^\`${command}\` does not take \`--yes\`: it belongs to \`clean\`$`),
    );
  }
  expect(() => parseStartArgs(['--yes'])).toThrow(
    /^`start` does not take `--yes`: it belongs to `clean`$/,
  );
});

test('a user who passes --severity with no value or another value gets an error that names the flag and says it takes high, medium or low', () => {
  for (const argv of [
    ['hunt', 'on', '--severity'],
    ['hunt', 'on', '--severity', 'High'],
  ]) {
    expect(() => parseArgs(argv)).toThrow(/^`--severity` takes `high`, `medium` or `low`$/);
  }
});

test('a user who passes --severity to anything other than hunt on gets an error that says it belongs to hunt on', () => {
  for (const argv of [['start'], ['hunt', 'off'], ['watch', 'on'], ['stop'], ['status']]) {
    expect(() => parseArgs([...argv, '--severity', 'high'])).toThrow(
      new RegExp(`^\`${argv.join(' ')}\` does not take \`--severity\`: it belongs to \`hunt on\`$`),
    );
  }
});
