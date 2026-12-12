import { _electron as electron, ElectronApplication, Page, TestInfo } from '@playwright/test';
import fs from 'fs';
import os from 'os';
import path from 'path';

export const APP_DIR = path.join(__dirname, '..', '..');
export const LIVE = process.env.E2E_TARGET === 'local';
/** The profile live mode signs in with, made once by hand with `npm run e2e:profile`. */
export const LIVE_PROFILE_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'Unbiase Code E2E');

export interface LaunchedApp {
  app: ElectronApplication;
  window: Page;
  userDataDir: string;
}

/** Starts the built app. In CI mode pass the fake server's page as startUrl. */
export async function launchApp(options: { startUrl?: string; userDataDir?: string } = {}): Promise<LaunchedApp> {
  const userDataDir = options.userDataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-e2e-'));
  const env: Record<string, string> = { ...(process.env as Record<string, string>), GENFLOWLY_USER_DATA_DIR: userDataDir };
  delete env.ELECTRON_RUN_AS_NODE;
  if (options.startUrl) env.GENFLOWLY_TEST_START_URL = options.startUrl;
  const app = await electron.launch({ args: [APP_DIR], env });
  const window = await app.firstWindow();
  return { app, window, userDataDir };
}

interface OpenRecorder {
  __opened?: string[];
}

/** Replaces shell.openExternal in the app's main process, so links are recorded, not opened. */
export async function recordExternalOpens(app: ElectronApplication): Promise<void> {
  await app.evaluate(({ shell }) => {
    const recorder = globalThis as unknown as OpenRecorder;
    recorder.__opened = [];
    shell.openExternal = async (url: string) => {
      recorder.__opened!.push(url);
    };
  });
}

export function externalOpens(app: ElectronApplication): Promise<string[]> {
  return app.evaluate(() => (globalThis as unknown as OpenRecorder).__opened ?? []);
}

/** On a failure, keeps a screenshot of the window with the test's results. */
export async function screenshotOnFailure(window: Page | undefined, testInfo: TestInfo): Promise<void> {
  if (!window || testInfo.status === testInfo.expectedStatus) return;
  try {
    await window.screenshot({ path: testInfo.outputPath('failure.png') });
  } catch {
    // The window may already be gone.
  }
}
