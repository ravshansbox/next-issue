import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { machineLabel, setMachineLabel } from '../src/shared/labels.mts';
import { installGh } from './fake-gh.mts';
import { tempDir } from './temp-dir.mts';

vi.mock('node:os', async (original) => ({
  ...(await original<typeof import('node:os')>()),
  hostname: () => 'ip-172-31-22-104.eu-central-1.compute.internal',
}));

test('a user on a machine with a long hostname sees the worker claim an issue with a machine label', async (t) => {
  const dir = await tempDir();
  const labels = join(dir, 'labels');
  await writeFile(labels, '');
  await installGh(
    t,
    dir,
    `#!/bin/sh
case "$1 $2" in
  "api --hostname") jq -Rn '[inputs | {name: .}]' "${labels}" ;;
  "label create")
    if [ "\${#3}" -gt 50 ]; then echo "HTTP 422: Validation Failed; name is too long (maximum is 50 characters)" >&2; exit 1; fi
    echo "$3" >> "${labels}" ;;
  "issue view") echo '{"labels":[]}' ;;
  "issue edit") grep -qx -- "$5" "${labels}" || { echo "'$5' not found" >&2; exit 1; } ;;
esac`,
  );
  const repo = { owner: 'acme', name: 'long-hostname', root: dir };
  await expect(setMachineLabel(repo, 7)).resolves.toBe(true);
  expect((await readFile(labels, 'utf8')).trim()).toMatch(/^machine:ip-172-31-22-104/);
});

test('a user with two machines whose long hostnames share their first 42 characters sees a different machine label for each', () => {
  const shared = 'build-runner-in-the-frankfurt-office-rack1';
  const first = machineLabel(`${shared}first`);
  const second = machineLabel(`${shared}second`);
  expect(first).not.toBe(second);
  expect(first.length).toBeLessThanOrEqual(50);
  expect(second.length).toBeLessThanOrEqual(50);
});

test('a user on a machine whose hostname just fits sees the whole hostname in the machine label', () => {
  const host = 'build-runner-in-the-frankfurt-office-rack1';
  expect(machineLabel(host)).toBe(`machine:${host}`);
});
