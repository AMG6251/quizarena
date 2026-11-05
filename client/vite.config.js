import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// During development, Vite serves the page and passes game traffic to the Node server.
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/api': 'http://localhost:3000',
      '/socket.io': { target: 'http://localhost:3000', ws: true },
    },
  },
});
