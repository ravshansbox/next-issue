import { writeFile } from 'node:fs/promises';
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
