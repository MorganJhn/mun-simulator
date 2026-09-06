import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/integration/**/*.test.ts'],
    environment: 'node',
    // The engine tests spin up real sqlite stores, leases, and poll loops;
    // on this 2CPU/2GB box full parallel forks starve them and produce
    // timing flakes. Two forks keep the suite stable within CPU limits.
    pool: 'forks',
    poolOptions: { forks: { maxForks: 2, minForks: 1 } },
    // Two-core CI runners need longer than the 5s default for tests that
    // drive full mock runs to completion (mock-run.test.ts completeBounded).
    testTimeout: 30_000,
  }
});
