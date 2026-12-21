import { expect, test } from 'vitest';
import { addUsage, emptyUsage } from '../src/shared/usage.mts';

test('the worker adds up every usage field of two agent runs', () => {
  const target = emptyUsage();
  addUsage(target, { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 });
  addUsage(target, { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 });
  expect(target).toStrictEqual({ input: 2, output: 4, cacheRead: 6, cacheWrite: 8, total: 20 });
});
