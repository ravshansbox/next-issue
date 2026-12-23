import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

const FULL_SUITE_PATHS = new Set([
  '.oxfmtrc.json',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'src/shared/config.mts',
  'test/harness.mts',
  'tsconfig.build.json',
  'tsconfig.json',
  'vitest.config.ts',
]);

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

function isDocumentation(path) {
  return path === 'README.md' || path === 'LICENSE' || path.startsWith('docs/');
}

function releaseTests() {
  return readdirSync(join(ROOT, '.github/scripts'))
    .filter((name) => name.endsWith('.test.sh'))
    .map((name) => `.github/scripts/${name}`)
    .sort();
}

function git(args, allowFailure = false) {
  const result = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  if (result.status !== 0) {
    if (allowFailure) return null;
    throw new Error(result.stderr.trim() || `git ${args.join(' ')} failed`);
  }
  return result.stdout;
}

function parseArgs(argv) {
  let base;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--base') {
      base = argv[++index] ?? '';
    } else if (arg.startsWith('--base=')) {
      base = arg.slice('--base='.length);
    } else if (arg === '--') {
      continue;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { base };
}

function changedPaths(base) {
  if (base !== undefined) {
    if (!base) return null;
    const commit = git(['rev-parse', '--verify', '--quiet', `${base}^{commit}`], true);
    if (commit === null) return null;
    const output = git(['diff', '--no-renames', '--name-only', '-z', base, 'HEAD'], true);
    if (output === null) return null;
    return output.split('\0').filter(Boolean);
  }
  const tracked = git(['diff', '--no-renames', '--name-only', '-z', 'HEAD'], true);
  const untracked = git(['ls-files', '--others', '--exclude-standard', '-z'], true);
  if (tracked === null || untracked === null) return null;
  return [...tracked.split('\0'), ...untracked.split('\0')].filter(Boolean);
}

function selection(paths, allowFullSuite) {
  const tests = new Set();
  const scripts = new Set();
  for (const path of paths) {
    if (isDocumentation(path)) continue;
    if (FULL_SUITE_PATHS.has(path)) {
      if (allowFullSuite) return fullSelection();
      continue;
    }
    if (path.startsWith('test/')) {
      if (/^test\/[^/]+\.test\.mts$/.test(path) && existsSync(join(ROOT, path))) {
        tests.add(path);
      } else if (allowFullSuite) {
        return fullSelection();
      }
    } else if (path.startsWith('.github/scripts/')) {
      const name = path.slice('.github/scripts/'.length);
      if (name.includes('/')) {
        if (allowFullSuite) return fullSelection();
        continue;
      }
      if (name.endsWith('.test.sh')) {
        if (existsSync(join(ROOT, path))) scripts.add(path);
        else if (allowFullSuite) return fullSelection();
      } else if (name.endsWith('.sh')) {
        const test = `.github/scripts/${name.slice(0, -'.sh'.length)}.test.sh`;
        if (existsSync(join(ROOT, test))) scripts.add(test);
        else if (allowFullSuite) return fullSelection();
      } else if (allowFullSuite) {
        return fullSelection();
      }
    } else if (path.startsWith('src/') && path.endsWith('.mts')) {
      const mapped = testsForSource(path);
      if (mapped.length === 0) {
        if (allowFullSuite) return fullSelection();
        continue;
      }
      for (const test of mapped) tests.add(test);
    } else if (allowFullSuite) {
      return fullSelection();
    }
  }
  return { full: false, tests: [...tests].sort(), scripts: [...scripts].sort() };
}

function fullSelection() {
  return { full: true, tests: [], scripts: releaseTests() };
}

function run(command, args) {
  const result = spawnSync(command, args, { cwd: ROOT, stdio: 'inherit' });
  return result.status === 0;
}

const { base } = parseArgs(process.argv.slice(2));
const ci = base !== undefined;
const paths = changedPaths(base);
const selected = ci && paths === null ? fullSelection() : selection(paths ?? [], ci);
let passed = true;

if (selected.full) {
  if (!run('vitest', ['run'])) passed = false;
} else if (selected.tests.length > 0) {
  if (!run('vitest', ['run', ...selected.tests])) passed = false;
}

for (const script of selected.scripts) {
  if (!run('bash', [join(ROOT, script)])) passed = false;
}

process.exit(passed ? 0 : 1);
