import { defineConfig } from 'vitest/config';

// Durable writes fsync, which is many times slower on Windows CI disks. A test
// that times out there leaves its storage worker open and fails its neighbours.
const slowDisk = process.platform === 'win32' && !!process.env.CI;

export default defineConfig({
  test: {
    globals: true,
    environment: 'node',
    testTimeout: slowDisk ? 60_000 : 5_000,
    hookTimeout: slowDisk ? 60_000 : 10_000,
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    coverage: {
      include: ['src/{main,shared,renderer,web}/**/*.{ts,tsx}'],
      exclude: ['src/main/main.ts', 'src/main/preload.ts', 'src/**/*.test.ts', 'src/**/*.test.tsx', 'src/**/vitest.config.ts'],
    },
  },
});
