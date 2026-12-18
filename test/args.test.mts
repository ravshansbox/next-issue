import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseArgs, USAGE } from '../src/shared/args.mts';

test('a user who runs start with no flags gets a run that watches and does not hunt', () => {
  const args = parseArgs(['start']);
  assert.equal(args.command, 'start');
  assert.equal(args.watch, true);
  assert.equal(args.hunt, false);
});

test('a user who passes --watch on or off gets a run that watches or does one pass', () => {
  assert.equal(parseArgs(['start', '--watch', 'on']).watch, true);
  assert.equal(parseArgs(['start', '--watch', 'off']).watch, false);
});

test('a user who passes --watch or --hunt with no value or another value gets an error that says it takes on or off', () => {
  for (const flag of ['--watch', '--hunt']) {
    for (const rest of [[], ['yes'], ['--help']]) {
      assert.throws(
        () => parseArgs(['start', flag, ...rest]),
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
    assert.throws(
      () => parseArgs(['start', ...argv]),
      /hunting needs watching: `--hunt on` does not go with `--watch off`/,
    );
  }
});

test('a user who runs watch or hunt with on or off gets that command and value', () => {
  for (const command of ['watch', 'hunt'] as const) {
    assert.deepEqual(
      [parseArgs([command, 'on']).command, parseArgs([command, 'on']).on],
      [command, true],
    );
    assert.equal(parseArgs([command, 'off']).on, false);
  }
});

test('a user who runs watch or hunt with no value or another value gets an error that says it takes on or off', () => {
  for (const command of ['watch', 'hunt']) {
    for (const rest of [[], ['yes']]) {
      assert.throws(
        () => parseArgs([command, ...rest]),
        new RegExp(`\`${command}\` takes \`on\` or \`off\``),
      );
    }
    assert.throws(() => parseArgs([command, 'on', 'off']), /Unknown argument: `off`/);
  }
});

test('a user who passes start, init, serve, stop, logs, watch or hunt first gets that command, and elsewhere gets an error', () => {
  assert.equal(parseArgs(['start']).command, 'start');
  assert.throws(() => parseArgs(['--watch', 'on', 'start']), /Unknown argument: `start`/);
  assert.equal(parseArgs(['stop']).command, 'stop');
  assert.equal(parseArgs(['init']).command, 'init');
  assert.throws(() => parseArgs(['--watch', 'on', 'init']), /Unknown argument: `init`/);
  assert.throws(() => parseArgs(['run']), /Unknown command: `run`/);
  assert.equal(parseArgs(['serve']).command, 'serve');
});

test('a user who passes an unknown option gets the run stopped', () => {
  assert.throws(() => parseArgs(['--nope']), /Unknown argument: `--nope`/);
  assert.throws(() => parseArgs(['--issue', '7']), /Unknown argument: `--issue`/);
});

test('a user who passes --hunt on asks to hunt and keeps watching, and --hunt off turns hunting off', () => {
  const args = parseArgs(['start', '--hunt', 'on']);
  assert.equal(args.hunt, true);
  assert.equal(args.watch, true);
  assert.equal(parseArgs(['start', '--hunt', 'off']).hunt, false);
});

test('a user who passes a flag to serve gets an error that serve does not take it', () => {
  for (const argv of [
    ['--hunt', 'on'],
    ['--watch', 'off'],
  ]) {
    assert.throws(
      () => parseArgs(['serve', ...argv]),
      new RegExp(`\`serve\` does not take \`${argv[0]}\``),
    );
  }
});

test('a user who passes an unknown flag or --help to serve gets the usual result', () => {
  assert.throws(() => parseArgs(['serve', '--unknown']), /Unknown argument: `--unknown`/);
  assert.equal(parseArgs(['serve', '--help']).help, true);
  assert.equal(parseArgs(['serve', '--help', '--hunt', 'on']).help, true);
});

test('a user who passes no argument gets no command', () => {
  assert.equal(parseArgs([]).command, undefined);
});

test('a user who passes a run flag with no command gets an error that says to use npx -y next-issue@latest start', () => {
  for (const argv of [
    ['--watch', 'on'],
    ['--hunt', 'on'],
  ]) {
    assert.throws(
      () => parseArgs(argv),
      /no command given: use `npx -y next-issue@latest start` to start a run/,
    );
  }
});

test('a user who passes --help with or without start asks for the usage', () => {
  assert.equal(parseArgs(['--help']).help, true);
  const args = parseArgs(['start', '--help']);
  assert.equal(args.help, true);
  assert.equal(args.command, 'start');
});

test('a user who passes --version with or without start asks for the version', () => {
  assert.equal(parseArgs(['--version']).version, true);
  const args = parseArgs(['--version', 'start']);
  assert.equal(args.version, true);
  assert.equal(args.command, 'start');
});

test('a user who passes a run flag to another command gets an error that names the flag and says it belongs to start', () => {
  for (const command of ['init', 'stop', 'logs', 'watch', 'hunt']) {
    for (const flag of ['--watch', '--hunt']) {
      assert.throws(
        () => parseArgs([command, flag, 'on']),
        new RegExp(`^Error: \`${command}\` does not take \`${flag}\`: it belongs to \`start\`$`),
      );
    }
  }
});

test('a user who passes update gets an unknown command error and a usage text that does not list it', () => {
  assert.throws(() => parseArgs(['update']), /Unknown command: `update`/);
  assert.doesNotMatch(USAGE, /update/);
});

test('a user who passes --scope to init, with or without a value, gets the unknown argument error and a usage text that does not list it', () => {
  for (const rest of [['user'], ['project'], []]) {
    assert.throws(() => parseArgs(['init', '--scope', ...rest]), /Unknown argument: `--scope`/);
  }
  assert.doesNotMatch(USAGE, /--scope/);
});

test('a user who passes --force to any command gets the unknown argument error', () => {
  for (const argv of [['init'], ['start'], ['serve'], ['stop'], ['logs'], ['watch', 'on']]) {
    assert.throws(() => parseArgs([...argv, '--force']), /Unknown argument: `--force`/);
  }
  assert.doesNotMatch(USAGE, /--force/);
});

test('a user who passes --cli pi, claude, codex or agy to start gets a run with that CLI, and with no --cli gets none', () => {
  assert.equal(parseArgs(['start', '--cli', 'pi']).cli, 'pi');
  assert.equal(parseArgs(['start', '--cli', 'claude']).cli, 'claude');
  assert.equal(parseArgs(['start', '--cli', 'codex']).cli, 'codex');
  assert.equal(parseArgs(['start', '--cli', 'agy']).cli, 'agy');
  assert.equal(parseArgs(['start']).cli, undefined);
});

test('a user who passes --cli with no value or another value gets an error that says it takes pi, claude, codex or agy', () => {
  for (const argv of [
    ['start', '--cli'],
    ['start', '--cli', 'gemini'],
  ]) {
    assert.throws(() => parseArgs(argv), /^Error: `--cli` takes `pi`, `claude`, `codex` or `agy`$/);
  }
});

test('a user who passes --cli to another command gets an error that says it belongs to start', () => {
  for (const command of ['init', 'serve', 'stop', 'status', 'logs']) {
    assert.throws(
      () => parseArgs([command, '--cli', 'pi']),
      new RegExp(`^Error: \`${command}\` does not take \`--cli\`: it belongs to \`start\`$`),
    );
  }
});

test('a user who runs get with or without a key gets that command and key', () => {
  assert.deepEqual([parseArgs(['get']).command, parseArgs(['get']).key], ['get', undefined]);
  assert.equal(parseArgs(['get', 'labels.ready']).key, 'labels.ready');
  assert.throws(() => parseArgs(['get', 'a', 'b']), /Unknown argument: `b`/);
});

test('a user who runs set with a key and one change gets that key and change', () => {
  assert.deepEqual(parseArgs(['set', 'concurrency', '2']).change, { kind: 'value', value: '2' });
  assert.deepEqual(parseArgs(['set', 'models.default', '--null']).change, { kind: 'null' });
  assert.deepEqual(parseArgs(['set', 'concurrency', '--default']).change, { kind: 'default' });
  assert.deepEqual(parseArgs(['set', 'ignoredChecks', '--append', 'lint']).change, {
    kind: 'append',
    value: 'lint',
  });
  assert.deepEqual(parseArgs(['set', 'ignoredChecks', '--remove', 'lint']).change, {
    kind: 'remove',
    value: 'lint',
  });
  assert.equal(parseArgs(['set', 'concurrency', '2']).key, 'concurrency');
});

test('a user who runs set with no change or more than one gets an error that says it takes exactly one', () => {
  for (const rest of [
    [],
    ['2', '--null'],
    ['--null', '--default'],
    ['--append', 'a', '--remove', 'b'],
    ['--append', 'a', '--append', 'b'],
  ]) {
    assert.throws(
      () => parseArgs(['set', 'concurrency', ...rest]),
      /`set` takes exactly one of a value, `--null`, `--default`, `--append <value>` and `--remove <value>`/,
    );
  }
});

test('a user who runs set with no key gets an error that says it takes a key', () => {
  for (const rest of [[], ['--null']]) {
    assert.throws(() => parseArgs(['set', ...rest]), /`set` takes a key/);
  }
});

test('a user who passes --append or --remove with no value gets an error that says it takes a value', () => {
  for (const flag of ['--append', '--remove']) {
    assert.throws(
      () => parseArgs(['set', 'ignoredChecks', flag]),
      new RegExp(`\`${flag}\` takes a value`),
    );
  }
});

test('a user who passes --null, --default, --append or --remove to another command gets an error that says it belongs to set', () => {
  for (const command of ['start', 'init', 'serve', 'stop', 'status', 'logs', 'get']) {
    for (const rest of [['--null'], ['--default'], ['--append', 'a'], ['--remove', 'a']]) {
      assert.throws(
        () => parseArgs([command, ...rest]),
        new RegExp(`\`${command}\` does not take \`${rest[0]}\`: it belongs to \`set\``),
      );
    }
  }
});

test('a user who reads the usage sees get and set with their options', () => {
  assert.match(USAGE, /^ {2}get \[key\]/m);
  assert.match(
    USAGE,
    /^ {2}set <key> <value>\|--null\|--default\|--append <value>\|--remove <value>/m,
  );
});

test('a user who passes --hunt-severity high, medium or low to start gets a run with that severity, and with no --hunt-severity gets none', () => {
  for (const severity of ['high', 'medium', 'low']) {
    assert.equal(parseArgs(['start', '--hunt-severity', severity]).huntSeverity, severity);
  }
  assert.equal(parseArgs(['start']).huntSeverity, undefined);
});

test('a user who passes --hunt-severity with no value or another value gets an error that names the flag and says it takes high, medium or low', () => {
  for (const argv of [
    ['start', '--hunt-severity'],
    ['start', '--hunt-severity', 'critical'],
  ]) {
    assert.throws(
      () => parseArgs(argv),
      /^Error: `--hunt-severity` takes `high`, `medium` or `low`$/,
    );
  }
});

test('a user who passes --hunt-severity to another command gets an error that says it belongs to start', () => {
  for (const argv of [['init'], ['stop'], ['status'], ['logs'], ['hunt', 'on'], ['watch', 'on']]) {
    assert.throws(
      () => parseArgs([...argv, '--hunt-severity', 'high']),
      new RegExp(
        `^Error: \`${argv[0]}\` does not take \`--hunt-severity\`: it belongs to \`start\`$`,
      ),
    );
  }
});

test('a user who runs hunt on --severity high, medium or low gets that severity, and hunt on with no --severity gets none', () => {
  for (const severity of ['high', 'medium', 'low']) {
    const args = parseArgs(['hunt', 'on', '--severity', severity]);
    assert.equal(args.command, 'hunt');
    assert.equal(args.on, true);
    assert.equal(args.severity, severity);
  }
  assert.equal(parseArgs(['hunt', 'on']).severity, undefined);
});

test('a user who passes --severity with no value or another value gets an error that names the flag and says it takes high, medium or low', () => {
  for (const argv of [
    ['hunt', 'on', '--severity'],
    ['hunt', 'on', '--severity', 'High'],
  ]) {
    assert.throws(() => parseArgs(argv), /^Error: `--severity` takes `high`, `medium` or `low`$/);
  }
});

test('a user who passes --severity to anything other than hunt on gets an error that says it belongs to hunt on', () => {
  for (const argv of [['start'], ['hunt', 'off'], ['watch', 'on'], ['stop'], ['status']]) {
    assert.throws(
      () => parseArgs([...argv, '--severity', 'high']),
      new RegExp(
        `^Error: \`${argv.join(' ')}\` does not take \`--severity\`: it belongs to \`hunt on\`$`,
      ),
    );
  }
});
