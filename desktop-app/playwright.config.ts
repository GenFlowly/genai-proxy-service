import { defineConfig } from '@playwright/test';

/**
 * End-to-end tests drive the real Electron app. CI mode (the default) points it at the fake
 * server's stub page; live mode (E2E_TARGET=local) shows localhost:3000 with a signed-in profile.
 */
export default defineConfig({
  testDir: './test/e2e',
  testMatch: '**/*.spec.ts',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  outputDir: 'test-results',
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : 'list',
});
