import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

if (process.env.LOGS_FORCE_LINUX === '1') {
  Object.defineProperty(process, 'platform', { value: 'linux' });
}

if (process.env.LOGS_HIDE_PROC === '1') {
  const readlinkSync = fs.readlinkSync;
  const readdirSync = fs.readdirSync;
  const writeFileSync = fs.writeFileSync;
  fs.readlinkSync = function (path, ...args) {
    if (String(path) === `/proc/${process.pid}/fd/${process.stdout.fd}`) {
      return 'pipe:[1021]';
    }
    return readlinkSync.call(fs, path, ...args);
  };
  fs.readdirSync = function (path, ...args) {
    if (String(path) === '/proc') {
      const marker = process.env.LOGS_PROC_MARKER;
      if (marker !== undefined && marker !== '') {
        writeFileSync.call(fs, marker, 'scanned\n');
      }
      return [];
    }
    return readdirSync.call(fs, path, ...args);
  };
  syncBuiltinESMExports();
}
