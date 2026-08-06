import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

export default defineConfig({
  root: resolve(import.meta.dirname),
  plugins: [react()],
  // §F1: the e2e build authenticates the UI as operator (matches the token
  // e2e.ts sets for the API server). Production builds omit the define and
  // ship a public-viewer UI.
  define: { 'import.meta.env.VITE_OPERATOR_TOKEN': JSON.stringify('e2e-operator-token') },
  server: {
    host: '127.0.0.1',
    port: 4413,
    proxy: { '/api': { target: 'http://127.0.0.1:4412' } },
  },
  build: { outDir: 'dist', emptyOutDir: true },
});
