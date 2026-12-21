import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { expect, test } from 'vitest';

const HELPER = new URL('temp-dir.mts', import.meta.url).href;

function folderAfterExit(parent?: string): string {
  const script = `const { tempDir } = await import(${JSON.stringify(HELPER)}); console.log(await tempDir(${parent === undefined ? '' : JSON.stringify(parent)}));`;
  return execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
  }).trim();
}

test('a test finds its temp folder gone after the test process exits', () => {
  const folder = folderAfterExit();
  expect(folder.length > 0).toBeTruthy();
  expect(existsSync(folder)).toBe(false);
});

test('a test finds its temp folder made in a given parent gone after the test process exits', () => {
  const folder = folderAfterExit('/tmp');
  expect(folder.startsWith('/tmp/')).toBeTruthy();
  expect(existsSync(folder)).toBe(false);
});
