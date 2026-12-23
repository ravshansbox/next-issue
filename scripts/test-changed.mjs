import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

const SOURCE_TEST_ALIASES = {
  land: ['landing-'],
  review: ['reviewer.test.mts'],
};

let testEntries;

function testsForSource(path) {
  const stem = basename(path, '.mts');
  testEntries ??= readdirSync(join(ROOT, 'test')).filter((name) => name.endsWith('.test.mts'));
  return testEntries
    .filter((name) => {
      if (name === `${stem}.test.mts` || name.startsWith(`${stem}-`)) return true;
      return (SOURCE_TEST_ALIASES[stem] ?? []).some(
        (alias) => name === alias || name.startsWith(alias),
      );
    })
    .map((name) => `test/${name}`)
    .sort();
}

function git(args) {
  const result = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  return result.status === 0 ? result.stdout : null;
}

function changedPaths() {
  const tracked = git(['diff', '--no-renames', '--name-only', '-z', 'HEAD']);
  const untracked = git(['ls-files', '--others', '--exclude-standard', '-z']);
  if (tracked === null || untracked === null) return [];
  return [...tracked.split('\0'), ...untracked.split('\0')].filter(Boolean);
}

function selection(paths) {
  const tests = new Set();
  const scripts = new Set();
  for (const path of paths) {
    if (path === 'src/shared/config.mts') continue;
    if (path.startsWith('test/')) {
      if (/^test\/[^/]+\.test\.mts$/.test(path) && existsSync(join(ROOT, path))) tests.add(path);
    } else if (path.startsWith('.github/scripts/')) {
      const name = path.slice('.github/scripts/'.length);
      if (name.includes('/') || !name.endsWith('.sh')) continue;
      const test = name.endsWith('.test.sh') ? path : `${path.slice(0, -'.sh'.length)}.test.sh`;
      if (existsSync(join(ROOT, test))) scripts.add(test);
    } else if (path.startsWith('src/') && path.endsWith('.mts')) {
      for (const test of testsForSource(path)) tests.add(test);
    }
  }
  return { tests: [...tests].sort(), scripts: [...scripts].sort() };
}

function run(command, args) {
  const result = spawnSync(command, args, { cwd: ROOT, stdio: 'inherit' });
  return result.status === 0;
}

for (const arg of process.argv.slice(2)) {
  if (arg !== '--') throw new Error(`unknown argument: ${arg}`);
}
const selected = selection(changedPaths());
let passed = true;

if (selected.tests.length > 0) {
  if (!run('vitest', ['run', ...selected.tests])) passed = false;
}

for (const script of selected.scripts) {
  if (!run('bash', [join(ROOT, script)])) passed = false;
}

process.exit(passed ? 0 : 1);
