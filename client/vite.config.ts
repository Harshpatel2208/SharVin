import { statSync } from 'node:fs';
import { extraCodes } from './src/i18n/languagePacks';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const languagePackSizes = Object.fromEntries(extraCodes.flatMap((code) => {
  const file = new URL('./public/locales/' + code + '.json', import.meta.url);
  const stat = statSync(file, { throwIfNoEntry: false });
  return stat?.isFile() ? [[code, stat.size]] : [];
}));
export default defineConfig({
  define: { __SHARVIN_LANGUAGE_PACK_SIZES__: JSON.stringify(languagePackSizes) },
  plugins: [react(), tailwindcss()],
  server: {
    // Listen on every local interface so phones/tablets on the same Wi-Fi can open the dev app.
    host: '0.0.0.0',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:5000',
        changeOrigin: true,
      },
      '/socket.io': {
        target: 'http://127.0.0.1:5000',
        ws: true,
        changeOrigin: true,
      },
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(moduleId) {
          const id = moduleId.replaceAll('\\', '/');
          if (
            id.includes('node_modules/react/') ||
            id.includes('node_modules/react-dom/') ||
            id.includes('node_modules/react-router/') ||
            id.includes('node_modules/react-router-dom/')
          ) {
            return 'vendor-react';
          }
          if (
            id.includes('node_modules/socket.io-client/') ||
            id.includes('node_modules/engine.io-client/')
          ) {
            return 'vendor-socket';
          }
          if (
            id.includes('node_modules/dexie/') ||
            id.includes('node_modules/dexie-react-hooks/')
          ) {
            return 'vendor-dexie';
          }
          if (id.includes('node_modules/lucide-react/')) {
            return 'vendor-icons';
          }
          if (id.includes('node_modules/@sentry/')) {
            return 'vendor-sentry';
          }
        },
      },
    },
  },
});
