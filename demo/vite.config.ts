import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  // Not an SPA: a runtime file that is missing from public/ must answer 404,
  // not index.html with a 200, or the workers fail on a decode error instead
  // of saying which file is missing.
  appType: 'mpa',
  plugins: [react()],
  // 127.0.0.1, not localhost: on macOS `localhost` binds [::1] only, and the
  // benchmark runner's default harness is http://127.0.0.1:4310/bench.html.
  server: { host: '127.0.0.1', port: 4310 },
  preview: { host: '127.0.0.1', port: 4310 },
  // The engine's workers are ES module workers (`new Worker(new URL(...), { type: 'module' })`).
  worker: { format: 'es' },
  // opencv-js is a 10 MB UMD file that throws when a worker evaluates it as an
  // ES module, unless Vite pre-bundles it.
  optimizeDeps: { include: ['@techstark/opencv-js'] },
  resolve: { dedupe: ['react', 'react-dom'] },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 12_000,
    // bench.html: the card benchmark's harness (src/bench.ts).
    rollupOptions: { input: { main: 'index.html', bench: 'bench.html' } },
  },
})
