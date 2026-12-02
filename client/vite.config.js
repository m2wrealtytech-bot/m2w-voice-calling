import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const apiTarget = process.env.API_TARGET || 'http://127.0.0.1:4000';
const proxy = {
  '/api': { target: apiTarget, changeOrigin: true },
  '/ws': { target: apiTarget.replace(/^http/, 'ws'), ws: true, changeOrigin: true }
};

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: true,
    port: 5173,
    strictPort: true,
    proxy
  },
  preview: {
    host: '0.0.0.0',
    allowedHosts: [process.env.RAILWAY_PUBLIC_DOMAIN].filter(Boolean),
    proxy
  }
});
