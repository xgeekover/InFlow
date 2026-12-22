import { defineConfig } from '@playwright/test';

/** Drives the built app (`npm run build` first). One at a time: the sample uses fixed ports. */
export default defineConfig({
  testDir: 'tests/e2e',
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  outputDir: 'test-results',
  use: { trace: 'retain-on-failure' },
});
