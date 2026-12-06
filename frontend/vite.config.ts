import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// In development the backend runs separately (npm run dev:backend); proxy the API to it.
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: { '/api': { target: 'http://localhost:4000', changeOrigin: true } },
  },
});
