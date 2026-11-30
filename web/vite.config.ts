import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { VitePWA } from 'vite-plugin-pwa';
import { pwaOptions } from '@freeappstore/sdk/pwa-config';

export default defineConfig({
  plugins: [react(), tailwindcss(), VitePWA(pwaOptions())],
  test: {
    setupFiles: ['./src/test/setup.ts'],
  },
});
