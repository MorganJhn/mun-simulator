import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';
export default defineConfig({
  root: resolve(import.meta.dirname),
  plugins: [react()],
  define: {
    // §27.3: a Vite-compiled operator token is NOT remote authentication.
    // The bundle default matches the explicit LOCAL dev token only; the API
    // entry fails startup unless MUN_OPERATOR_TOKEN is set.
    'import.meta.env.VITE_OPERATOR_TOKEN': JSON.stringify(process.env.VITE_OPERATOR_TOKEN ?? process.env.MUN_OPERATOR_TOKEN ?? 'dev-operator-token'),
  },
  server: {
    host: '127.0.0.1',
    port: Number(process.env.MUN_WEB_PORT ?? 4311),
    // tailscale serve presents the tailnet DNS name; allow any *.ts.net host
    allowedHosts: ['.ts.net'],
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${Number(process.env.MUN_API_PORT ?? 4310)}`,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        // Vendor split only: isolates react/react-dom into a stable chunk
        // for long-term caching. No app code splitting (single-page op UI).
        manualChunks: { vendor: ['react', 'react-dom'] },
      },
    },
  },
});

