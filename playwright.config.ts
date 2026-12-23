import { defineConfig } from '@playwright/test';

/** Drives the built app (`npm run build` first). One at a time: the sample uses fixed ports. */
export default defineConfig({
  testDir: 'tests/e2e',
  // FC_EXECUTABLE=<path> checks a packaged app instead of the build in `out/`.
  testMatch: process.env.FC_EXECUTABLE
    ? 'packaged.spec.ts'
    : ['app.spec.ts', 'engines.spec.ts', 'errors.spec.ts', 'load.spec.ts', 'isolation.spec.ts', 'layout.spec.ts'],
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: 'test-results',
  use: { trace: 'retain-on-failure' },
});
