import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { expect, test } from 'vitest';
import { tempDir } from '../temp-dir.mts';

test('the fixture creates a temporary folder and keeps it while the test runs', async () => {
  const folder = await tempDir();
  expect(existsSync(folder)).toBe(true);
  await writeFile(process.env['TEMP_DIR_USE_OUTPUT']!, folder);
});
