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
      reuseExistingServer: true,
      timeout: 30_000,
    },
    {
      command: 'node node_modules/vite/bin/vite.js --config apps/web/vite.e2e.config.ts',
      url: 'http://127.0.0.1:4413',
      reuseExistingServer: true,
      timeout: 30_000,
    },
  ],
});
