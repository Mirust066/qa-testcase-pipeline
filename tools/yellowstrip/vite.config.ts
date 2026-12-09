import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath, URL } from 'node:url'

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url))

export default defineConfig({
  root: r('./src/renderer'),
  base: './',
  plugins: [react()],
  resolve: {
    alias: {
      '@shared': r('./src/shared')
    }
  },
  build: {
    outDir: r('./dist/renderer'),
    emptyOutDir: true,
    target: 'chrome124',
    chunkSizeWarningLimit: 1200
  },
  server: {
    port: 5288,
    strictPort: true
  }
})
