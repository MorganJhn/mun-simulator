import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: false,
  // The e2e API executes mock-run commands synchronously on the event loop;
  // parallel workers starve each other's command round-trips, so the suite
  // runs on one worker. 90 s test timeout covers vite cold transforms.
  workers: 1,
  timeout: 90_000,
  expect: { timeout: 8_000 },
  use: {
    baseURL: 'http://127.0.0.1:4413',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  webServer: [
    {
      command: 'node --import tsx apps/api/src/e2e.ts',
      url: 'http://127.0.0.1:4412/health',
      // Fresh server on CI (isolation: e2e.ts wipes its DB at boot, a reused
      // server would accumulate runs across invocations); locally reuse a
      // running server to skip cold start.
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
      // §remediation S3 (§20.2): the live-activity spec holds mock provider
      // calls for runs seeded 'hold-e2e' so the in-flight state is
      // observable; every other run is unaffected.
      env: { MUN_E2E_HOLD_SEED: 'hold-e2e', MUN_E2E_HOLD_MS: '4000', MUN_PRINCIPAL_TOKENS: JSON.stringify({ 'e2e-delegate': 'e2e-delegate-secret' }) },
    },
    {
      command: 'node node_modules/vite/bin/vite.js --config apps/web/vite.e2e.config.ts',
      url: 'http://127.0.0.1:4413',
      // Same as above: reuse locally, fresh on CI.
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
    },
  ],
});
