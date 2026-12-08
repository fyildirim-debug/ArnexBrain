import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const backend = process.env.ARNEX_DEV_BACKEND ?? 'http://localhost:8787';

export default defineConfig({
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true, sourcemap: false },
  server: {
    port: 5173,
    proxy: Object.fromEntries(['/api', '/oauth', '/mcp', '/.well-known', '/healthz', '/g'].map((p) => [p, { target: backend, changeOrigin: false }])),
  },
});
