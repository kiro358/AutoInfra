import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
    // PR79: spreadsheet/formula tests exceed the 5s default under
    // parallel load (local + CI), flaking the deploy verify gate.
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
