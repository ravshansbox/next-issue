import { homedir } from 'node:os';
import { join } from 'node:path';
import { STATE_DIR, stateDir } from './state.mts';

export function workerPaths(root: string): {
  socketPath: string;
  lockPath: string;
  logPath: string;
} {
  const directory = stateDir(root);
  return {
    socketPath: join(directory, 'worker.sock'),
    lockPath: join(directory, 'worker.lock'),
    logPath: join(directory, 'worker.log'),
  };
}

export function daemonPaths(home = homedir()): {
  socketPath: string;
  lockPath: string;
  logPath: string;
} {
  const directory = join(home, STATE_DIR);
  return {
    socketPath: join(directory, 'daemon.sock'),
    lockPath: join(directory, 'daemon.lock'),
    logPath: join(directory, 'daemon.log'),
  };
}

export function checkSocketPath(path: string, platform = process.platform): void {
  const size = platform === 'linux' ? 108 : 104;
  const length = Buffer.byteLength(path);
  if (length >= size) {
    throw new Error(
      `the socket path ${path} is too long for this system: ${length} bytes, at most ${size - 1}`,
    );
  }
}
