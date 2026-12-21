import fs from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { run } from '../src/shared/exec.mts';
import { LOG_KEEP_BYTES, LOG_LIMIT_BYTES, trimLog } from '../src/worker/worker-log.mts';
import { tempDir } from './temp-dir.mts';

test('a worker leaves worker.log whole while a shown command can write to it, and trims it after', async () => {
  const root = await tempDir();
  const logPath = join(root, 'worker.log');
  const line = `${'x'.repeat(99)}\n`;
  await writeFile(logPath, line.repeat(LOG_LIMIT_BYTES / line.length + 10));
  const before = (await stat(logPath)).size;
  const command = run(process.execPath, ['-e', 'setTimeout(() => {}, 300)'], { show: true });
  trimLog(logPath);
  expect((await stat(logPath)).size).toBe(before);
  await command;
  trimLog(logPath);
  const text = await readFile(logPath, 'utf8');
  expect(text.length <= LOG_KEEP_BYTES, `worker.log holds ${text.length} bytes`).toBeTruthy();
  expect(text.endsWith(line)).toBeTruthy();
});

test('a worker that trims worker.log keeps a line that another process appends during the trim', async (t) => {
  const root = await tempDir();
  const logPath = join(root, 'worker.log');
  const line = `${'x'.repeat(99)}\n`;
  await writeFile(logPath, line.repeat(LOG_LIMIT_BYTES / line.length + 10));
  const readSync = fs.readSync;
  let appended = false;
  vi.spyOn(fs, 'readSync').mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
    const read = readSync(...args);
    if (!appended) {
      appended = true;
      fs.appendFileSync(logPath, 'written during the trim\n');
    }
    return read;
  }) as never);
  syncBuiltinESMExports();
  t.onTestFinished(syncBuiltinESMExports);
  trimLog(logPath);
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  const text = await readFile(logPath, 'utf8');
  expect(appended).toBe(true);
  expect(text.length <= LOG_KEEP_BYTES + 100, `worker.log holds ${text.length} bytes`).toBeTruthy();
  expect(text.endsWith(`${line}written during the trim\n`)).toBeTruthy();
});
