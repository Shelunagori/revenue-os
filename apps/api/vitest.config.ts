import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: ['./test/global-setup.ts'],
    setupFiles: ['../../packages/config/fake-clock.ts'],
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 60_000,
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      exclude: [
        'src/server.ts',
        'src/db/seed.ts',
        'src/scripts/**',
        'src/db/types.ts',
        // exercised by test/global-setup.ts, which runs outside the coverage process
        'src/db/bootstrap.ts',
        'src/db/migrate.ts',
      ],
      thresholds: { lines: 80, functions: 80, branches: 80, statements: 80 },
    },
  },
});
