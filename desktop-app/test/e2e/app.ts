import { _electron as electron, ElectronApplication, expect, Page, TestInfo } from '@playwright/test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { CLEAN_SHELL_ENV } from '../cleanShell';
import { FAKE_CLI_ENV, FAKE_CLI_PATH, fixturePath } from '../fake-cli/fakeCli';

export const APP_DIR = path.join(__dirname, '..', '..');
export const LIVE = process.env.E2E_TARGET === 'local';
/** The profile live mode signs in with, made once by hand with `npm run e2e:profile`. */
export const LIVE_PROFILE_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'Unbiase Code E2E');

/**
 * CI mode never runs a real coding CLI: Claude Code is the fake CLI, answering its version and a
 * signed-in status from the recorded fixtures. Codex and OpenCode aren't installed, whatever this
 * Mac has (paths with nothing there), unless a test points one at the fake CLI.
 */
export const FAKE_CLAUDE_CODE_ENV: Record<string, string> = {
  GENFLOWLY_CLI_PATH_CLAUDE_CODE: FAKE_CLI_PATH,
  GENFLOWLY_CLI_PATH_CODEX: path.join(os.tmpdir(), 'no-codex-in-ci-mode'),
  GENFLOWLY_CLI_PATH_OPENCODE: path.join(os.tmpdir(), 'no-opencode-in-ci-mode'),
  GENFLOWLY_CLI_PASS_ENV: FAKE_CLI_ENV.join(','),
  FAKE_CLI_ANSWERS: JSON.stringify({
    '--version': fixturePath('claude-code', 'version'),
    'auth status': fixturePath('claude-code', 'auth-signed-in'),
  }),
};

/**
 * Codex as the fake CLI instead, answering from its own recorded fixtures. Claude Code isn't
 * installed then: the answers are Codex's, so Claude Code's checks would replay the job's fixture.
 */
export const FAKE_CODEX_ENV: Record<string, string> = {
  GENFLOWLY_CLI_PATH_CODEX: FAKE_CLI_PATH,
  GENFLOWLY_CLI_PATH_CLAUDE_CODE: path.join(os.tmpdir(), 'no-claude-code-in-this-test'),
  FAKE_CLI_ANSWERS: JSON.stringify({
    '--version': fixturePath('codex', 'version'),
    'login status': fixturePath('codex', 'auth-signed-in'),
  }),
};

export interface LaunchedApp {
  app: ElectronApplication;
  window: Page;
  userDataDir: string;
}

/** Starts the built app. In CI mode pass the fake server's page as startUrl. */
export async function launchApp(
  options: { startUrl?: string; userDataDir?: string; env?: Record<string, string> } = {},
): Promise<LaunchedApp> {
  const userDataDir = options.userDataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-e2e-'));
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    GENFLOWLY_USER_DATA_DIR: userDataDir,
    ...(options.startUrl && { ...FAKE_CLAUDE_CODE_ENV, ...CLEAN_SHELL_ENV }),
    ...options.env,
  };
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

/** The app's window with this title, once it is open. */
export async function windowTitled(app: ElectronApplication, title: string): Promise<Page> {
  let found: Page | undefined;
  await expect.poll(async () => {
    for (const page of app.windows()) if ((await page.title().catch(() => '')) === title) found = page;
    return !!found;
  }, { timeout: 15_000 }).toBe(true);
  return found!;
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

interface RunnerProbe {
  __unbiaseRunner?: { state(): { kind: string }; label(): string; logs: string };
}

/** The runner's state and its menu bar line, read in the app's main process. */
export async function runnerState(app: ElectronApplication): Promise<{ kind: string; label: string; logs: string }> {
  return app.evaluate(() => {
    const probe = (globalThis as unknown as RunnerProbe).__unbiaseRunner!;
    return { kind: probe.state().kind, label: probe.label(), logs: probe.logs };
  });
}

/** Every file under a folder that contains the text, for checking a secret never reached disk. */
export function filesContaining(dir: string, text: string): string[] {
  const found: string[] = [];
  const walk = (folder: string) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && fs.readFileSync(full).includes(text)) found.push(full);
    }
  };
  walk(dir);
  return found;
}
