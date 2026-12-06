import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ isSsrBuild }) => ({
  plugins: [react()],
  server: {
    port: 4173,
    proxy: {
      '/api': process.env.SCOUT_API_PROXY ?? 'http://127.0.0.1:3001',
      '/events': process.env.SCOUT_API_PROXY ?? 'http://127.0.0.1:3001',
      '/.well-known': process.env.SCOUT_API_PROXY ?? 'http://127.0.0.1:3001',
      // The "Let … in?" page is the SPA; its Allow/Cancel post and the rest go to the API.
      '/oauth': {
        target: process.env.SCOUT_API_PROXY ?? 'http://127.0.0.1:3001',
        bypass: (request) => (request.method === 'GET' && request.url?.startsWith('/oauth/authorize') ? '/index.html' : undefined),
      },
    },
  },
  preview: {
    port: 4173,
  },
  // The server build (npm run build:server) gives its chunks stable names: a
  // running server lazily imports ./mcp.js on the first /mcp request, and an
  // in-place rebuild that fails before the restart must not leave it pointing
  // at a deleted content-hashed file.
  build: isSsrBuild
    ? {
        rollupOptions: {
          input: { index: 'server/index.ts', pcparts: 'server/pcparts-worker.ts' },
          output: { entryFileNames: '[name].js', chunkFileNames: '[name].js' },
        },
      }
    : {
        outDir: 'dist',
        emptyOutDir: true,
        rollupOptions: {
          output: {
            manualChunks: (id) => {
              if (id.includes('node_modules/react/') || id.includes('node_modules/react-dom/') || id.includes('node_modules/scheduler/')) return 'react-vendor';
              if (id.includes('node_modules/lucide-react/')) return 'icons';
              return undefined;
            },
          },
        },
      },
}));
