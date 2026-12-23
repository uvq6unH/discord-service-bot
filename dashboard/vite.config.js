import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig({
  plugins: [
    react(),
  ],
  resolve: {
    alias: { '@': path.resolve(__dirname, './src') },
  },
  build: {
    // Output ra ngoài project — cùng cấp với thư mục dashboard/
    // Tức là: <repo-root>/public-react/
    // Đây là thư mục static được Express serve trực tiếp.
    outDir: '../public-react',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules')) {
            if (id.includes('/react/') || id.includes('/react-dom/') || id.includes('/react-router')) {
              return 'vendor-react';
            }
            if (id.includes('@tanstack/react-query')) {
              return 'vendor-query';
            }
            if (id.includes('lucide-react')) {
              return 'vendor-icons';
            }
          }
          if (id.replace(/\\/g, '/').includes('/shared/i18n/translations.js')) {
            return 'i18n';
          }
          return undefined;
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api':    { target: 'http://localhost:10001', changeOrigin: true },
      '/auth':   { target: 'http://localhost:10001', changeOrigin: true },
      '/health': { target: 'http://localhost:10001', changeOrigin: true },
    },
  },
});
