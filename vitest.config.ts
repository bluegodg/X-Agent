import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
    exclude: ['node_modules/**', 'dist/**', '.analysis/**', '.archify/**'],
    testTimeout: 15000,
    hookTimeout: 15000,
    maxWorkers: 3,
  },
});
