import { defineConfig } from '@playwright/test';
import { harnessEnv } from './src/main/hidden';

/**
 * End-to-end tests drive the real Electron app. CI mode (the default) points it at the fake
 * server's stub page; live mode (E2E_TARGET=local) shows localhost:3500 with a signed-in profile.
 * The app runs hidden (UA-466): nothing on screen unless GENFLOWLY_VISIBLE=1.
 */
Object.assign(process.env, harnessEnv(process.env));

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
