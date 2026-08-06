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
  }
});
