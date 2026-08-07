import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

// §3.5: tokenless build for the operator-configuration e2e. Deliberately
// defines NO VITE_OPERATOR_TOKEN — the built UI must fail closed at
// bootstrap (main.tsx renders the configuration error, never a spectator
// workspace). Built separately into dist-tokenless and previewed on 4414 by
// playwright.prod.config.ts; `pnpm exec vite build --config
// apps/web/vite.tokenless.config.ts` must run before the prod e2e suite.
export default defineConfig({
  root: resolve(import.meta.dirname),
  plugins: [react()],
  build: { outDir: 'dist-tokenless', emptyOutDir: true },
  preview: {
    host: '127.0.0.1',
    port: 4414,
    proxy: { '/api': { target: 'http://127.0.0.1:4412' } },
  },
});
