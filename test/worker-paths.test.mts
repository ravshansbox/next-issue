import { expect, test } from 'vitest';
import { checkSocketPath } from '../src/shared/worker-paths.mts';

test('a worker whose socket path is too long for the system says so', () => {
  expect(() => checkSocketPath(`/${'a'.repeat(103)}`, 'darwin')).toThrow(
    /the socket path \/a+ is too long for this system: 104 bytes, at most 103/,
  );
  expect(() => checkSocketPath(`/${'a'.repeat(102)}`, 'darwin')).not.toThrow();
  expect(() => checkSocketPath(`/${'a'.repeat(106)}`, 'linux')).not.toThrow();
});
