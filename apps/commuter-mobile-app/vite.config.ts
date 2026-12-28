import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const gatewayTarget = process.env.VITE_PROXY_TARGET || 'http://localhost:18080';

export default defineConfig({
  plugins: [react()],
  server: {
    host: true,
    port: 5173,
    proxy: {
      '/auth': {
        target: gatewayTarget,
        changeOrigin: true,
      },
      '/trips': {
        target: gatewayTarget,
        changeOrigin: true,
      },
      '/bookings': {
        target: gatewayTarget,
        changeOrigin: true,
      },
      '/vehicles': {
        target: gatewayTarget,
        changeOrigin: true,
      },
      '/route': {
        target: gatewayTarget,
        changeOrigin: true,
      },
      '/rides': {
        target: gatewayTarget,
        changeOrigin: true,
      },
      '/matches': {
        target: gatewayTarget,
        changeOrigin: true,
      },
      '/multi-stop': {
        target: gatewayTarget,
        changeOrigin: true,
      },
      '/wallet': {
        target: gatewayTarget,
        changeOrigin: true,
      },
      '/carbon': {
        target: gatewayTarget,
        changeOrigin: true,
      },
      '/fair-split': {
        target: gatewayTarget,
        changeOrigin: true,
      },
      '/safety': {
        target: gatewayTarget,
        changeOrigin: true,
      },
      '/otp': {
        target: gatewayTarget,
        changeOrigin: true,
      },
      '/sos': {
        target: gatewayTarget,
        changeOrigin: true,
      },
    },
  },
});
