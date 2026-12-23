import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // Listen on 0.0.0.0 so a phone on the same Wi-Fi can open the dev server.
    host: true,
    proxy: {
      '/api': 'http://localhost:5000',
      '/uploads': 'http://localhost:5000',
      '/static': 'http://localhost:5000',
    },
  },
  preview: { host: true, port: 4173 },
});
