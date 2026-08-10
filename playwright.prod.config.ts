import { defineConfig } from '@playwright/test';
import baseConfig from './playwright.config';

// §CI: the production-build e2e configuration. The API e2e server is the
// same one the base config boots; the web app is the PRODUCTION BUILD
// (apps/web/vite.prod.config.ts + `vite build --config
// apps/web/vite.e2e.config.ts`) served by `vite preview` instead of the
// vite dev server. The html reporter produces playwright-report/ for CI
// artifact upload.
export default defineConfig({
  ...baseConfig,
  reporter: [['list'], ['html', { open: 'never' }]],
  // §remediation: the mock-run API executes commands synchronously on the
  // event loop, so parallel workers starve each other's command
  // round-trips and multiply the per-run audit queries — the suite is
  // deterministic only at workers=1. §13.1: retries are ZERO — the gate
  // fails on the first failure; a flaky spec is fixed, not retried.
  workers: 1,
  retries: 0,
  webServer: [
    {
      command: 'node --import tsx apps/api/src/e2e.ts',
      url: 'http://127.0.0.1:4412/health',
      // Fresh server per suite run: e2e.ts wipes its database at boot, and
      // reusing a lingering server would let the DB accumulate runs across
      // invocations and flood the API (see apps/api/src/e2e.ts).
      reuseExistingServer: false,
      timeout: 30_000,
      // §remediation S3 (§20.2): the live-activity spec holds mock provider
      // calls for runs seeded 'hold-e2e' so the in-flight state is
      // observable; every other run is unaffected.
      // MUN_PRINCIPAL_TOKENS must match the base config's webServer env: the
      // delegate-lobby privacy tests authenticate a real principal
      // (e2e-delegate/e2e-delegate-secret) against the production API.
      env: { MUN_E2E_HOLD_SEED: 'hold-e2e', MUN_E2E_HOLD_MS: '4000', MUN_PRINCIPAL_TOKENS: JSON.stringify({ 'e2e-delegate': 'e2e-delegate-secret' }) },
    },
    {
      command: 'node node_modules/vite/bin/vite.js preview --config apps/web/vite.prod.config.ts',
      url: 'http://127.0.0.1:4413',
      reuseExistingServer: false,
      timeout: 30_000,
    },
    {
      // §3.5: tokenless build — proves the operator console fails closed
      // without VITE_OPERATOR_TOKEN (no spectator UI). Requires `vite build
      // --config apps/web/vite.tokenless.config.ts` (dist-tokenless) before
      // the suite, same as the operator build.
      command: 'node node_modules/vite/bin/vite.js preview --config apps/web/vite.tokenless.config.ts',
      url: 'http://127.0.0.1:4414',
      reuseExistingServer: false,
      timeout: 30_000,
    },
  ],
});
