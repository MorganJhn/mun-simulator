import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

export default defineConfig({
  root: resolve(import.meta.dirname),
  plugins: [react()],
  // §3.5: the e2e build authenticates the UI as operator (matches the token
  // e2e.ts sets for the API server). Production builds without the define
  // FAIL CLOSED at bootstrap — main.tsx renders the operator-configuration
  // error and never mounts a spectator workspace.
  // §revision 2.0 E: VITE_E2E=1 marks this build as a test seam — the paging
  // localStorage overrides (munStreamPageSize / munMaxRetainedOlderPages)
  // are honored ONLY here (and clamped downward); production builds ignore
  // them entirely.
  define: {
    'import.meta.env.VITE_OPERATOR_TOKEN': JSON.stringify('e2e-operator-token'),
    'import.meta.env.VITE_E2E': JSON.stringify('1'),
  },
  server: {
    host: '127.0.0.1',
    port: 4413,
    proxy: { '/api': { target: 'http://127.0.0.1:4412' } },
  },
  build: { outDir: 'dist', emptyOutDir: true },
});
