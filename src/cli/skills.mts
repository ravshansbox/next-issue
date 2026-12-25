import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { hasCode, message } from '../shared/errors.mts';
import { unlessMissing } from '../shared/files.mts';
import { git, succeeds } from '../shared/git.mts';
import { OWN_SKILLS } from '../shared/own-skills.mts';

const SKILLS = join(import.meta.dirname, '..', '..', 'skills');

const SKILL_PARENTS = ['.claude', '.agents'];

const OWNERSHIP_MARKER = '.next-issue-skill';
const OWNERSHIP_MARKER_TEXT = 'next-issue\n';
const LEGACY_SKILL_HASHES = new Set([
  '63a98dad2d685f149c7b1249d0bacf652a18d73f5cf084e2afd4afc5f81a3139',
  '91d0a092720128a3317d5c587c3e31ec3a9e0a5c8436a5d082cfa213a2c2af38',
  '17604b4cce9f81eee4212cf517543abb7d8d2990c7348fb10195923a04417af8',
  'a45a0a79f0756fa3ec202feaee8511c8a77fd756eae26a6d98d33cd2ac1f7c80',
  'f049837d13aa87990de09ecab477fae3c535922550390318f53260f8d9869392',
  '373dc298b4efcf54df807f4aebf51e4911cf59636b03d74a32b35e99a0880f3b',
  'f497ea4d08da6425b0548d580f19259101c817f5944c467260da4efc2beacd04',
  'dfcc369ad8bb14473195d8e11f32ab5d6308fe1bb2f6f9cedc50a926a8579456',
  '01425eab6db51e79692fe00d8dd0bfb4c90aaa09c49776659fb209e791f9b0ad',
  'e5766e59d31ce0b3d4aa2f3830b6a1fb247d1aded84dbabf5888eec8f7758e2d',
  '93d7e204524580eb42d69def8bf7b79ff5e9a5c5b4e17bbf15476d4e208e5200',
  '4cdb8e7b23a7d9fc27c999645b35151bd223ecf9201b99ec6e29ca6856178621',
  '53eca980e7b1e53dca48d4d6c4eee3e6d6a038d59e5a1f37123ea40b2bd20f10',
  '29ec7ed8ff6f1931940647f9e952c6f7cbbaa280d562d02be5d25850b2c12a8e',
  'b169669f2e0237cff234e7ed41d4dceb40939053ad4e192c5a300b257c9b9e36',
  '47e05b353b609af0545608d8d3de0007483e53cc01dd29e51912f699aa59b62a',
  'be6223e9b49c3629c83fa6f4a48a1f16222cecddec11ef6a8238089cc3aa0e28',
  'a29643863a465aa7005ee6178ff09f1f5c8b26bcbfa880bc2dbad3fb1827715d',
  '3e8597e60d9b040f7c7bafc51bb54d7cbe28c8d15a07a7368ca935462ad0e095',
  '67a9985f4b4a7a5b8649015fafc935803f3b8334a9029c6d9d83b394b09af170',
  '936280ee46f38f113b3746e2a260e25b8d6dd64d51d69c2d9fdb8662bdf299ce',
  'bd7e5febe22c4d1d42886dbd085f87a9cfb12bbdd454647d13bff83bdcabe9ce',
  'f56fcbe9a56461b8eefa60b6e34d6bb043faa85e9392256c519e8b0a11165a13',
  '061b557fc1428fe7de0c85cb3d566871e4afe903ba400ed93403da94e02082a4',
  '9161c5764aff3caf9d84465f3c38f1ccc52ecdb82b7734be37a6b42d23c57071',
  '32c6d5a0c934f8cc56d617af2bd42d31fe3d9215d356a6ebd246abacfbec63fd',
  '9a6d67b7bc3762155429dc82348e11cca3e211509667f352e853d59df3a382ab',
  '011746353d064c62ca271c989d6708bdb2c81c65392e8507815faebe78d483eb',
  'ffc8f35a32e2719a322493b76d8a91b8292117d6730fe899a2ecf839910a37d2',
  '717bc840808c3015711895368f265daec4c967c8d0b4f8d7f12a9a4c1d0a2460',
  'c49471ad82a673aa079b53a34761562c740bbee78285c12f942fe77846c4cec7',
]);

export const PROJECT_SKILL_FOLDERS = SKILL_PARENTS.flatMap((parent) =>
  OWN_SKILLS.map((name) => `${parent}/skills/${name}/`),
);

async function ask(question: string, output: NodeJS.WritableStream): Promise<string> {
  const prompt = createInterface({ input: process.stdin, output });
  const closed = new Promise<never>((_, reject) => {
    prompt.once('close', () => reject(new Error('stdin closed before an answer')));
  });
  try {
    return (await Promise.race([prompt.question(question), closed])).trim().toLowerCase();
  } finally {
    prompt.close();
  }
}

function skillsFolders(base: string): string[] {
  return SKILL_PARENTS.map((parent) => join(base, parent, 'skills'));
}

async function removeUserSkills(root: string): Promise<string[]> {
  if (homedir() === root) {
    return [];
  }
  const notes: string[] = [];
  for (const folder of skillsFolders(homedir())) {
    for (const name of OWN_SKILLS) {
      const target = join(folder, name);
      const info = await unlessMissing(() => lstat(target));
      if (info === undefined) {
        continue;
      }
      if (info.isDirectory() && (await isKnownShippedSkill(target, name))) {
        await rm(target, { recursive: true, force: true });
        notes.push(`removed ${target}`);
      } else {
        notes.push(`kept ${target}: edited or not a known next-issue copy`);
      }
    }
  }
  return notes;
}

const EXCHANGE = `
import ctypes
import os
import sys

source = os.fsencode(sys.argv[1])
target = os.fsencode(sys.argv[2])
libc = ctypes.CDLL(None, use_errno=True)
if sys.platform == 'darwin':
    exchange = libc.renamex_np
    exchange.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
    exchange.restype = ctypes.c_int
    result = exchange(source, target, 0x2)
else:
    exchange = getattr(libc, 'renameat2', None)
    if exchange is not None:
        exchange.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        exchange.restype = ctypes.c_int
        result = exchange(-100, source, -100, target, 0x2)
    else:
        numbers = {'x86_64': 316, 'aarch64': 276, 'arm64': 276, 'riscv64': 276}
        libc.syscall.restype = ctypes.c_long
        result = libc.syscall(numbers[os.uname().machine], -100, source, -100, target, 0x2)
if result != 0:
    sys.stderr.write(os.strerror(ctypes.get_errno()) + '\\n')
    sys.exit(1)
`;

async function exchangePaths(source: string, target: string): Promise<void> {
  await promisify(execFile)('python3', ['-c', EXCHANGE, source, target]);
}

async function removeAbandonedStaging(parent: string): Promise<void> {
  for (const name of await readdir(parent)) {
    const pid = /^next-issue-skill-(\d+)-/.exec(name)?.[1];
    if (pid === undefined || Number(pid) === process.pid) {
      continue;
    }
    try {
      process.kill(Number(pid), 0);
    } catch (error) {
      if (hasCode(error, 'ESRCH')) {
        await rm(join(parent, name), { recursive: true, force: true });
      }
    }
  }
}

async function stagingRoot(folder: string): Promise<string> {
  const parent = dirname(folder);
  await mkdir(folder, { recursive: true });
  await removeAbandonedStaging(parent);
  return mkdtemp(join(parent, `next-issue-skill-${process.pid}-`));
}

async function replaceSkill(
  folder: string,
  name: string,
  action: 'wrote' | 'updated' = 'wrote',
): Promise<string> {
  const target = join(folder, name);
  const root = await stagingRoot(folder);
  const staging = join(root, name);
  try {
    await cp(join(SKILLS, name), staging, { recursive: true });
    try {
      await rename(staging, target);
    } catch (error) {
      if (!hasCode(error, 'EEXIST') && !hasCode(error, 'ENOTEMPTY')) {
        throw error;
      }
      try {
        await exchangePaths(staging, target);
      } catch (error) {
        if (action !== 'updated') {
          throw error;
        }
        const stderr = error instanceof Error && 'stderr' in error ? error.stderr : undefined;
        const reason = (typeof stderr === 'string' && stderr.trim()) || message(error);
        return `skipped refresh of ${target}: ${reason}`;
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  return `${action} ${target}`;
}

export async function installSkills(root: string): Promise<string[]> {
  const notes: string[] = [];
  for (const folder of skillsFolders(root)) {
    for (const name of OWN_SKILLS) {
      const target = join(folder, name);
      if ((await skillHash(target)) !== undefined && !(await isOwnSkill(target))) {
        notes.push(`kept ${target}: not a next-issue skill`);
      } else {
        notes.push(await replaceSkill(folder, name));
      }
    }
  }
  return [...notes, ...(await removeUserSkills(root))];
}

async function skillHash(folder: string): Promise<string | undefined> {
  let entries: Dirent[];
  try {
    entries = await readdir(folder, { recursive: true, withFileTypes: true });
  } catch (error) {
    if (hasCode(error, 'ENOENT')) {
      return undefined;
    }
    throw error;
  }
  const files = entries
    .filter((entry) => entry.isFile() && entry.name !== '.DS_Store')
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
  const hash = createHash('sha256');
  for (const file of files) {
    hash.update(`${file.slice(folder.length)}\0`);
    hash.update(await readFile(file));
    hash.update('\0');
  }
  return hash.digest('hex');
}

async function isOwnSkill(folder: string, hash?: string): Promise<boolean> {
  let marker: string | undefined;
  try {
    marker = await readFile(join(folder, OWNERSHIP_MARKER), 'utf8');
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) {
      throw error;
    }
  }
  if (marker === OWNERSHIP_MARKER_TEXT) {
    return true;
  }
  const installed = hash ?? (await skillHash(folder));
  return installed !== undefined && LEGACY_SKILL_HASHES.has(installed);
}

async function isKnownShippedSkill(folder: string, name: string): Promise<boolean> {
  const files = await readdir(folder, { withFileTypes: true });
  if (!files.every((file) => file.name === '.DS_Store' || file.isFile())) {
    return false;
  }
  const hash = await skillHash(folder);
  return (
    hash !== undefined &&
    ((await skillHash(join(SKILLS, name))) === hash || LEGACY_SKILL_HASHES.has(hash))
  );
}

async function isTracked(root: string, folder: string): Promise<boolean> {
  return (await git(root, ['ls-files', '--', folder])) !== '';
}

export async function uninstallSkills(root: string): Promise<string[]> {
  const notes: string[] = [];
  for (const parent of SKILL_PARENTS) {
    for (const name of OWN_SKILLS) {
      const folder = `${parent}/skills/${name}`;
      const target = join(root, folder);
      const paths = [parent, `${parent}/skills`, folder];
      let directory = true;
      for (const path of paths) {
        const info = await unlessMissing(() => lstat(join(root, path)));
        if (info === undefined || !info.isDirectory()) {
          if (info !== undefined) {
            notes.push(`kept ${folder}: ${path} is not a directory`);
          }
          directory = false;
          break;
        }
      }
      if (!directory) {
        continue;
      }
      if (await isTracked(root, folder)) {
        notes.push(`kept ${folder}: tracked by git`);
        continue;
      }
      if (await isKnownShippedSkill(target, name)) {
        await rm(target, { recursive: true, force: true });
        notes.push(`removed ${folder}`);
      } else {
        notes.push(`kept ${folder}: edited or not a known next-issue copy`);
      }
    }
  }
  return notes;
}

async function refreshFolders(folders: string[], name: string, shipped: string | undefined) {
  const notes: string[] = [];
  const hashes = await Promise.all(folders.map((folder) => skillHash(join(folder, name))));
  if (hashes.every((hash) => hash === undefined)) {
    return undefined;
  }
  for (const [index, folder] of folders.entries()) {
    const hash = hashes[index];
    if (hash === shipped) {
      continue;
    }
    if (hash === undefined) {
      notes.push(await replaceSkill(folder, name));
    } else if (await isOwnSkill(join(folder, name), hash)) {
      notes.push(await replaceSkill(folder, name, 'updated'));
    } else {
      notes.push(`kept ${join(folder, name)}: not a next-issue skill`);
    }
  }
  return notes;
}

export async function refreshSkills(root: string): Promise<string[]> {
  const project = skillsFolders(root);
  const notes: string[] = [];
  for (const name of OWN_SKILLS) {
    const shipped = await skillHash(join(SKILLS, name));
    const projectNotes = await refreshFolders(project, name, shipped);
    if (projectNotes === undefined) {
      for (const folder of project) {
        notes.push(await replaceSkill(folder, name));
      }
    } else {
      notes.push(...projectNotes);
    }
  }
  return [...notes, ...(await removeUserSkills(root))];
}

export async function untrackSkills(root: string): Promise<string[]> {
  const folders: string[] = [];
  for (const folder of PROJECT_SKILL_FOLDERS) {
    if ((await isTracked(root, folder)) && (await isOwnSkill(join(root, folder.slice(0, -1))))) {
      folders.push(folder);
    }
  }
  if (folders.length === 0) {
    return [];
  }
  const tracked = `git tracks the next-issue skills in ${folders.join(', ')}`;
  const untrack = `git rm -r --cached -- ${folders.join(' ')}`;
  if (process.stdin.isTTY !== true) {
    throw new Error(
      `${tracked}; untrack them in ${root} with \`${untrack}\`, commit and push the removal, and run \`npx -y next-issue@latest start\` again`,
    );
  }
  const answer = await ask(`${tracked}. Untrack them? (y/n) `, process.stderr);
  if (answer !== 'y' && answer !== 'yes') {
    throw new Error(`${tracked}; \`npx -y next-issue@latest start\` needs them untracked`);
  }
  const committed =
    (await succeeds(root, ['rev-parse', '--quiet', '--verify', 'HEAD'])) &&
    (await git(root, ['ls-tree', '-r', '--name-only', 'HEAD', '--', ...folders])) !== '';
  await git(root, ['rm', '-r', '-q', '--cached', '-f', '--ignore-unmatch', '--', ...folders]);
  return [
    committed
      ? `untracked ${folders.join(', ')} (staged); commit and push the removal`
      : `untracked ${folders.join(', ')}`,
  ];
}
