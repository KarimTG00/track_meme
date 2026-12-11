import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// `npm run build` -> web/dist, servi par src/web/server.js. `npm run web:dev` : développement, API relayée vers le port 8080.
export default defineConfig({
  root: import.meta.dirname,
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true },
  server: { proxy: { '/api': 'http://localhost:8080' } },
});
