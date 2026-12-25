import { rmSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

const folders: string[] = [];

function removeFolders(): void {
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
}

process.on('exit', removeFolders);
if ((globalThis as { __vitest_worker__?: unknown }).__vitest_worker__ !== undefined) {
  afterAll(removeFolders);
}

export async function tempDir(parent = tmpdir()): Promise<string> {
  const folder = await mkdtemp(join(parent, 'next-issue-'));
  folders.push(folder);
  return folder;
}
