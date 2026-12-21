import { expect, test } from 'vitest';
import { isNewer } from '../src/shared/protocol.mts';

test('a client sees a version as newer only when a part of it is greater', () => {
  expect(isNewer('2.0.1', '2.0.0')).toBe(true);
  expect(isNewer('2.10.0', '2.9.0')).toBe(true);
  expect(isNewer('2.0.0', '2.0.0')).toBe(false);
  expect(isNewer('1.9.9', '2.0.0')).toBe(false);
});

test('a client sees a release as newer than its pre-releases, and later pre-releases as newer', () => {
  expect(isNewer('2.5.1', '2.5.1-beta.1')).toBe(true);
  expect(isNewer('2.5.1-beta.1', '2.5.1')).toBe(false);
  expect(isNewer('2.5.0-beta.2', '2.5.0-beta.1')).toBe(true);
  expect(isNewer('2.5.0-beta.10', '2.5.0-beta.9')).toBe(true);
  expect(isNewer('2.5.0-beta', '2.5.0-alpha.3')).toBe(true);
  expect(isNewer('2.5.0-beta.1', '2.5.0-beta')).toBe(true);
  expect(isNewer('2.5.0-beta.1', '2.5.0-beta.1')).toBe(false);
  expect(isNewer('2.5.0-beta.1', '2.4.9')).toBe(true);
});
