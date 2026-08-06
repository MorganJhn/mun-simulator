import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/integration/**/*.test.ts'],
    environment: 'node',
    // The engine tests spin up real sqlite stores, leases, and poll loops;
    // on this WSL2 box (3.7 GiB RAM) full parallel forks starve them and
    // produce timing flakes. Three forks keep the suite fast and stable.
    pool: 'forks',
    poolOptions: { forks: { maxForks: 3, minForks: 1 } },
    // Two-core CI runners need longer than the 5s default for tests that
    // drive full mock runs to completion (mock-run.test.ts completeBounded).
    testTimeout: 30_000,
  }
});
