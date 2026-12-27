import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type TestContext } from 'vitest';
import { tempDir } from './temp-dir.mts';

const JQ_WRAPPER = `#!/bin/sh
raw="$(dirname "$0")/gh-raw"
filter=""
filtered=false
previous=""
for arg in "$@"; do
  if [ "$previous" = "--jq" ]; then filter="$arg"; filtered=true; fi
  previous="$arg"
done
if [ "$1 $2 $5 $6" = "api --hostname --jq .full_name" ]; then
  name="$(sh "$raw" "$@" 2>/dev/null | jq -er .full_name 2>/dev/null)" || name="\${4#repos/}"
  printf '%s\\n' "$name"
  exit 0
fi
if [ "$filtered" = false ]; then exec sh "$raw" "$@"; fi
output="$(sh "$raw" "$@")" || exit $?
printf '%s\\n' "$output" | jq -r "$filter"
`;

export async function installGh(t: TestContext, dir: string, script: string): Promise<void> {
  await writeFile(join(dir, 'gh-raw'), script);
  await writeFile(join(dir, 'gh'), JQ_WRAPPER, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  t.onTestFinished(() => {
    process.env.PATH = process.env.PATH?.replace(`${dir}:`, '');
  });
}

export const DENIED = 'HTTP 403: Resource not accessible by integration';

export type Issues = Record<number, 'OPEN' | 'CLOSED' | 'UNREADABLE' | 'MISSING'>;

export type FakeIssues = ((issue: number) => Promise<string[]>) & {
  setState: (issue: number, state: Issues[number]) => Promise<void>;
};

export async function fakeIssues(
  t: TestContext,
  issues: Issues,
  labels: Record<number, string[]> = {},
  defaultBranch = 'main',
): Promise<FakeIssues> {
  const dir = await tempDir();
  const script = join(dir, 'gh.cjs');
  const store = join(dir, 'labels.json');
  await writeFile(store, JSON.stringify(labels));
  const states = join(dir, 'issues.json');
  await writeFile(states, JSON.stringify(issues));
  await writeFile(
    script,
    `const fs = require('node:fs');
const issues = JSON.parse(fs.readFileSync(${JSON.stringify(states)}, 'utf8'));
const store = ${JSON.stringify(store)};
const labels = JSON.parse(fs.readFileSync(store, 'utf8'));
const args = process.argv.slice(2);
const values = (name) =>
  args.flatMap((arg, index) => (args[index - 1] === name ? [arg] : []));
const fail = (text) => {
  process.stderr.write(text + '\\n');
  process.exit(1);
};
const has = (number, label) =>
  (labels[number] ?? []).some((name) => name.toLowerCase() === label.toLowerCase());
const json = (number) => ({
  number: Number(number),
  title: 'Issue ' + number,
  body: '',
  createdAt: '2026-01-01T00:00:00Z',
  labels: (labels[number] ?? []).map((name) => ({ name })),
  state: issues[number],
});
const matches = (number) => {
  const search = values('--search').join(' ');
  const wanted = [...search.matchAll(/(-?)label:((?:"[^"]*"|[^ ,]+)(?:,(?:"[^"]*"|[^ ,]+))*)/g)];
  return (
    values('--label').every((label) => has(number, label)) &&
    wanted.every(([, not, group]) => {
      const any = group.match(/"[^"]*"|[^,]+/g).map((label) => label.replaceAll('"', ''));
      return any.some((label) => has(number, label)) !== (not === '-');
    })
  );
};
if (args[0] === 'repo' && args[1] === 'view') {
  console.log(JSON.stringify({ defaultBranchRef: { name: ${JSON.stringify(defaultBranch)} } }));
} else if (args[0] === 'issue' && args[1] === 'view') {
  const number = args[2];
  if ([undefined, 'MISSING'].includes(issues[number])) fail('Could not resolve to an issue or pull request');
  if (issues[number] === 'UNREADABLE') fail('${DENIED}');
  console.log(JSON.stringify(json(number)));
} else if (args[0] === 'issue' && args[1] === 'list') {
  const state = (values('--state')[0] ?? 'open').toUpperCase();
  const found = Object.keys(issues).filter(
    (number) =>
      issues[number] !== 'UNREADABLE' &&
      (state === 'ALL' || issues[number] === state) &&
      matches(number),
  );
  console.log(JSON.stringify(found.map(json)));
} else if (args[0] === 'issue' && args[1] === 'edit') {
  const number = args[2];
  const removed = values('--remove-label')
    .flatMap((value) => value.split(','))
    .map((label) => label.toLowerCase());
  labels[number] = [
    ...(labels[number] ?? []).filter((name) => !removed.includes(name.toLowerCase())),
    ...values('--add-label'),
  ];
  fs.writeFileSync(store, JSON.stringify(labels));
} else {
  fail('unexpected: ' + args.join(' '));
}
`,
  );
  await installGh(t, dir, `exec "${process.execPath}" "${script}" "$@"\n`);
  const labelsOf = async (issue: number) => JSON.parse(await readFile(store, 'utf8'))[issue] ?? [];
  const setState = async (issue: number, state: Issues[number]) => {
    const current = JSON.parse(await readFile(states, 'utf8'));
    await writeFile(states, JSON.stringify({ ...current, [issue]: state }));
  };
  return Object.assign(labelsOf, { setState });
}

export async function idleGh(t: TestContext): Promise<NodeJS.ProcessEnv> {
  await installGh(
    t,
    await tempDir(),
    `#!/bin/sh
case "$1 $2" in
  "repo view") echo '{"defaultBranchRef":{"name":"main"}}' ;;
  "issue list") echo '[]' ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`,
  );
  return { ...process.env };
}

export async function baseGh(): Promise<void> {
  const dir = await tempDir();
  await writeFile(join(dir, 'gh-raw'), BASE_GH);
  await writeFile(join(dir, 'gh'), JQ_WRAPPER, { mode: 0o755 });
  await writeFile(join(dir, 'npx'), FAILING_NPX, { mode: 0o755 });
  process.env.PATH = `${dir}:${process.env.PATH}`;
}

const BASE_GH = `#!/bin/sh
case "$1 $2" in
  "repo view") echo '{"defaultBranchRef":{"name":"main"}}' ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;

const FAILING_NPX = `#!/bin/sh
echo "npx is unavailable in this test" >&2
exit 1
`;
