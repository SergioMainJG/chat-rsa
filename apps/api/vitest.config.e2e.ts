import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    globals: true,
    // Every file boots a whole Nest app, all in parallel: under load a setup takes seconds, more than
    // the 10 s default allows. A setup that hangs still fails.
    hookTimeout: 30_000,
    // Real-cost password hashing (64 MiB scrypt) and worker start-ups share the CPU with every other
    // file; a test that hangs still fails.
    include: ['**/*.e2e-spec.ts'],
    root: './',
    testTimeout: 20_000,
  },
});
