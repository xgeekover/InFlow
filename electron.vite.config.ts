import { resolve } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'electron-vite';

const src = (p: string) => resolve(import.meta.dirname, 'src', p);

export default defineConfig({
  main: {
    build: {
      rollupOptions: {
        // One entry per process or worker, so each loads only what it needs.
        input: {
          index: src('main/index.ts'),
          host: src('host/host-entry.ts'),
          data: src('host/data-entry.ts'),
          runs: src('host/runs-entry.ts'),
          'pipeline-worker': src('host/workers/pipeline-worker.ts'),
          'line-worker': src('host/workers/line-worker.ts'),
          'load-worker': src('host/workers/load-worker.ts'),
          'exec-worker': src('host/workers/exec-worker.ts'),
          'endpoint-worker': src('host/workers/endpoint-worker.ts'),
          'storage-worker': src('host/workers/storage-worker.ts'),
          'report-worker': src('host/workers/report-worker.ts'),
        },
        output: { format: 'es', entryFileNames: '[name].js', chunkFileNames: 'chunks/[name]-[hash].js' },
      },
    },
  },
  preload: {
    build: {
      rollupOptions: {
        input: { index: src('preload/index.ts') },
        output: { format: 'cjs', entryFileNames: '[name].cjs' },
      },
    },
  },
  renderer: {
    root: src('renderer'),
    resolve: { alias: { '@': src('renderer') } },
    plugins: [react(), tailwindcss()],
    build: { rollupOptions: { input: src('renderer/index.html') } },
  },
});
