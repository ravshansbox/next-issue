import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: fileURLToPath(new URL('../..', import.meta.url)),
  test: {
    include: ['test/fixtures/worker-teardown.fixture.mts'],
    testTimeout: 0,
    hookTimeout: 0,
  },
});
