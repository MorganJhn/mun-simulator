import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

// §CI: the production-build e2e configuration — `vite preview` serves the
// BUILD OUTPUT (dist/) instead of the dev server. The operator-token define
// is applied at BUILD time by `vite build --config apps/web/vite.e2e.config.ts`,
// so the built UI authenticates as the operator exactly like the dev e2e
// server does. preview.proxy is required: server.proxy does not carry over
// to preview.
// §revision 2.0 E: this is a TEST build — VITE_E2E=1 marks it as such so the
// scaled paging e2e (stream-paging.spec.ts) can shrink budgets via
// localStorage. The real production build (vite.config.ts) never defines
// VITE_E2E and therefore ignores paging overrides entirely.
export default defineConfig({
  root: resolve(import.meta.dirname),
  plugins: [react()],
  define: {
    'import.meta.env.VITE_OPERATOR_TOKEN': JSON.stringify('e2e-operator-token'),
    'import.meta.env.VITE_E2E': JSON.stringify('1'),
  },
  build: { outDir: 'dist', emptyOutDir: true },
  preview: {
    host: '127.0.0.1',
    port: 4413,
    proxy: { '/api': { target: 'http://127.0.0.1:4412' } },
  },
});
