import { defineConfig } from 'vite';

const apiPort = process.env.PORT ?? '4173';

export default defineConfig({
  server: {
    host: '0.0.0.0',
    port: 5173,
    strictPort: true,
    proxy: {
      '/ws': { target: `ws://127.0.0.1:${apiPort}`, ws: true },
      '/healthz': { target: `http://127.0.0.1:${apiPort}` },
    },
  },
});
