import { expect, test } from 'vitest';
import { harness } from './harness.mts';

test('a user whose repository has no checks gets the landed change done', async (t) => {
  const target = await harness(t, { baseChecks: ['none'] });
  expect((await target.run()).outcome).toBe('done');
});
