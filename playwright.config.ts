import { defineConfig } from '@playwright/test';

/** Drives the built app (`npm run build` first). One at a time: the sample uses fixed ports. */
export default defineConfig({
  testDir: 'tests/e2e',
  // WB_EXECUTABLE=<path> checks a packaged app instead of the build in `out/`.
  testMatch: process.env.WB_EXECUTABLE ? 'packaged.spec.ts' : ['workbench.spec.ts', 'load.spec.ts'],
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: 'test-results',
  use: { trace: 'retain-on-failure' },
});
