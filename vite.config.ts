import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const serverUrl = process.env.CMU_SERVER_URL ?? 'http://127.0.0.1:4700';

export default defineConfig({
  root: 'src/web',
  plugins: [react()],
  build: {
    outDir: '../../dist/web',
    emptyOutDir: true,
    // Served from localhost only; one bundle (incl. all highlight.js grammars) is fine.
    chunkSizeWarningLimit: 2000,
  },
  server: {
    proxy: {
      '/api': serverUrl,
      '/files': serverUrl,
      '/attachments': serverUrl,
      '/collab': { target: serverUrl, ws: true },
    },
  },
});
