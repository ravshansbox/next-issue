import { readFile, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { expect, test, type TestContext } from 'vitest';
import { type CommandRecord, setCommandObserver } from '../src/shared/exec.mts';
import {
  ensureLabel,
  machineLabel,
  setLabel,
  setMachineLabel,
  staleLabels,
} from '../src/shared/labels.mts';
import { lines } from '../src/shared/text.mts';
import { installGh } from './fake-gh.mts';
import { tempDir } from './temp-dir.mts';

const MANAGED = ['status:todo', 'status:in-progress', 'status:in-review', 'status:done'];

test('the worker removes only a label that is present', () => {
  expect(staleLabels('status:in-review', MANAGED, ['status:todo', 'type: bug'])).toStrictEqual([
    'status:todo',
  ]);
});

test('the worker removes a present label held in another case by its own name', () => {
  expect(staleLabels('status:in-review', MANAGED, ['Status:Todo'])).toStrictEqual(['Status:Todo']);
});

test('the worker never removes the label it adds', () => {
  expect(staleLabels('status:done', MANAGED, ['status:done', 'status:in-review'])).toStrictEqual([
    'status:in-review',
  ]);
});

async function fakeGh(t: TestContext, listed = 'status:todo'): Promise<string> {
  const dir = await tempDir();
  const labels = join(dir, 'labels');
  await writeFile(labels, 'status:todo\n');
  const script = `#!/bin/sh
case "$1 $2" in
  "api --hostname") printf '${listed}' | jq -Rn '[inputs | {name: .}]' ;;
  "label create")
    if grep -qx -- "$3" "${labels}"; then echo "label with name $3 already exists" >&2; exit 1; fi
    echo "$3" >> "${labels}" ;;
  "issue view"|"pr view") echo '{"labels":[]}' ;;
  "issue edit"|"pr edit") ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;
  await installGh(t, dir, script);
  return dir;
}

test('the worker creates a missing label once and records no failed command', async (t) => {
  const dir = await fakeGh(t);
  const seen: CommandRecord[] = [];
  setCommandObserver((record) => seen.push(record));
  t.onTestFinished(async () => {
    await setCommandObserver(() => undefined);
  });
  const repo = { owner: 'acme', name: 'labels', root: dir };
  await setLabel(repo, 1, 'status:todo', []);
  await setLabel(repo, 1, 'status:new', []);
  expect(seen.filter((record) => record.code !== 0)).toStrictEqual([]);
  expect(await readFile(join(dir, 'labels'), 'utf8')).toBe('status:todo\nstatus:new\n');
});

test('the worker tries a label create again when it failed', async (t) => {
  const dir = await fakeGh(t, '');
  const seen: CommandRecord[] = [];
  setCommandObserver((record) => seen.push(record));
  t.onTestFinished(async () => {
    await setCommandObserver(() => undefined);
  });
  const repo = { owner: 'acme', name: 'retry', root: dir };
  await setLabel(repo, 1, 'status:todo', []);
  await setLabel(repo, 1, 'status:todo', []);
  const creates = seen.filter(
    (record) => record.args[0] === 'label' && record.args[1] === 'create',
  );
  expect(creates.length).toBe(2);
});

test('the worker creates a label again when a person deleted it after the worker read the labels', async (t) => {
  const dir = await tempDir();
  const labels = join(dir, 'labels');
  await writeFile(labels, 'status:todo\n');
  const script = `#!/bin/sh
case "$1 $2" in
  "api --hostname") jq -Rn '[inputs | {name: .}]' "${labels}" ;;
  "label create") echo "$3" >> "${labels}" ;;
  "issue view") echo '{"labels":[]}' ;;
  "issue edit") grep -qx -- "$5" "${labels}" || { echo "'$5' not found" >&2; exit 1; } ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;
  await installGh(t, dir, script);
  const repo = { owner: 'acme', name: 'deleted', root: dir };
  await setLabel(repo, 1, 'status:todo', []);
  await writeFile(labels, '');
  await setLabel(repo, 1, 'status:todo', []);
  expect(await readFile(labels, 'utf8')).toBe('status:todo\n');
});

test('the worker shows the create error when the label create fails twice', async (t) => {
  const dir = await tempDir();
  const script = `#!/bin/sh
case "$1 $2" in
  "api --hostname") echo '[]' ;;
  "label create") echo "permission denied" >&2; exit 1 ;;
  "issue view") echo '{"labels":[]}' ;;
  "issue edit") echo "'$5' not found" >&2; exit 1 ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;
  await installGh(t, dir, script);
  const repo = { owner: 'acme', name: 'forbidden', root: dir };
  await expect(setLabel(repo, 1, 'status:todo', [])).rejects.toThrow(
    /label create .*permission denied/,
  );
});

test('the worker creates a missing label and leaves a known one alone', async (t) => {
  const dir = await fakeGh(t);
  const repo = { owner: 'acme', name: 'ensure', root: dir };
  await ensureLabel(repo, 'status:todo');
  await ensureLabel(repo, 'source:hunt');
  expect(await readFile(join(dir, 'labels'), 'utf8')).toBe('status:todo\nsource:hunt\n');
});

test('the worker accepts an existing label listed after the first 1,000 labels of the repository', async (t) => {
  const dir = await tempDir();
  const labels = join(dir, 'labels');
  const others = Array.from({ length: 1000 }, (_, index) => `other-${index}\n`).join('');
  await writeFile(labels, `${others}source:hunt\n`);
  const script = `#!/bin/sh
case "$1 $2" in
  "api --hostname") jq -Rn '[inputs | {name: .}]' "${labels}" ;;
  "label create")
    if grep -qx -- "$3" "${labels}"; then echo "label with name $3 already exists" >&2; exit 1; fi
    echo "$3" >> "${labels}" ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;
  await installGh(t, dir, script);
  const repo = { owner: 'acme', name: 'many', root: dir };
  await ensureLabel(repo, 'source:hunt');
  expect(await readFile(labels, 'utf8')).toBe(`${others}source:hunt\n`);
});

async function issueLabelsGh(t: TestContext, failAdd: boolean): Promise<string> {
  const dir = await tempDir();
  const held = join(dir, 'held');
  await writeFile(held, 'status:in-progress\n');
  const script = `#!/bin/sh
case "$1 $2" in
  "api --hostname") echo '[{"name":"status:in-progress"},{"name":"status:in-review"}]' ;;
  "issue view") jq -Rn '{labels: [inputs | {name: .}]}' "${held}" ;;
  "issue edit")
    shift 3
    add=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --remove-label) grep -vx -- "$2" "${held}" > "${held}.new"; mv "${held}.new" "${held}" ;;
        --add-label) add="$2" ;;
      esac
      shift 2
    done
    if [ -n "$add" ]; then
      if [ ${failAdd} = true ]; then echo 'HTTP 403: forbidden' >&2; exit 1; fi
      echo "$add" >> "${held}"
    fi ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;
  await installGh(t, dir, script);
  return dir;
}

test('the worker keeps the old status label on an issue when GitHub fails to add the new one', async (t) => {
  const dir = await issueLabelsGh(t, true);
  const repo = { owner: 'acme', name: 'add-fails', root: dir };
  await expect(setLabel(repo, 1, 'status:in-review', MANAGED)).rejects.toThrow(/forbidden/);
  expect(await readFile(join(dir, 'held'), 'utf8')).toBe('status:in-progress\n');
});

test('the worker replaces the old status label on an issue with the new one', async (t) => {
  const dir = await issueLabelsGh(t, false);
  const repo = { owner: 'acme', name: 'add-works', root: dir };
  await setLabel(repo, 1, 'status:in-review', MANAGED);
  expect(await readFile(join(dir, 'held'), 'utf8')).toBe('status:in-review\n');
});

test('the worker derives the machine label from the hostname in lower case', () => {
  expect(machineLabel('Ravshans-MacBook-Pro.local')).toBe('machine:ravshans-macbook-pro.local');
});

async function machineGh(t: TestContext): Promise<string> {
  const dir = await tempDir();
  const held = join(dir, 'held');
  const labels = join(dir, 'labels');
  await writeFile(held, 'status:todo\n');
  await writeFile(labels, 'status:todo\nstatus:in-progress\nstatus:in-review\nstatus:done\n');
  const script = `#!/bin/sh
case "$1 $2" in
  "api --hostname") jq -Rn '[inputs | {name: .}]' "${labels}" ;;
  "label create") echo "$3" >> "${labels}" ;;
  "issue view") jq -Rn '{labels: [inputs | {name: .}]}' "${held}" ;;
  "issue edit")
    shift 3
    add=""
    while [ $# -gt 0 ]; do
      case "$1" in
        --remove-label) grep -vx -- "$2" "${held}" > "${held}.new"; mv "${held}.new" "${held}" ;;
        --add-label) add="$2" ;;
      esac
      shift 2
    done
    if [ -n "$add" ]; then echo "$add" >> "${held}"; fi ;;
  *) echo "unexpected: $*" >&2; exit 1 ;;
esac
`;
  await installGh(t, dir, script);
  return dir;
}

test('the worker that claims an untagged issue adds its own machine label, created on first use', async (t) => {
  const dir = await machineGh(t);
  const repo = { owner: 'acme', name: 'machine', root: dir };
  await setLabel(repo, 1, 'status:in-progress', MANAGED);
  await setMachineLabel(repo, 1);
  const own = `machine:${hostname().toLowerCase()}`;
  expect(lines(await readFile(join(dir, 'held'), 'utf8'))).toStrictEqual([
    'status:in-progress',
    own,
  ]);
  expect(lines(await readFile(join(dir, 'labels'), 'utf8')).at(-1)).toStrictEqual(own);
});

test('the worker keeps the machine label when the issue moves on to in-review and done', async (t) => {
  const dir = await machineGh(t);
  const repo = { owner: 'acme', name: 'machine-kept', root: dir };
  await setLabel(repo, 1, 'status:in-progress', MANAGED);
  await setMachineLabel(repo, 1);
  await setLabel(repo, 1, 'status:in-review', MANAGED);
  await setLabel(repo, 1, 'status:done', MANAGED);
  expect(lines(await readFile(join(dir, 'held'), 'utf8'))).toStrictEqual([
    `machine:${hostname().toLowerCase()}`,
    'status:done',
  ]);
});
