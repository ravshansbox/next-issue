import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.mts'],
    setupFiles: ['test/setup-home.mts'],
    testTimeout: 0,
    hookTimeout: 0,
    restoreMocks: true,
    sequence: { hooks: 'list' },
  },
});
