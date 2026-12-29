import { _electron as electron, BrowserContext, ElectronApplication, expect, Page, test, TestInfo } from '@playwright/test';
import { ChildProcess, execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { harnessEnv } from '../../src/main/hidden';
import { LOCAL_SERVER_TITLE, SECRET_TITLE } from '../../src/main/jobDialogs';
import { LOCAL_LEVELS_FILE } from '../../src/runner/localLevels';
import { CLEAN_SHELL_ENV } from '../cleanShell';
import { FAKE_CLI_ENV, FAKE_CLI_PATH, fixturePath } from '../fake-cli/fakeCli';
import type { FakeJob } from '../fake-server/fakeServer';

export const APP_DIR = path.join(__dirname, '..', '..');
export const LIVE = process.env.E2E_TARGET === 'local';
/** The profile live mode signs in with, made once by hand with `npm run e2e:profile`. */
export const LIVE_PROFILE_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'Unbiase Code E2E');

/** The access token each live launch's web app last sent our API. */
const sentBearers = new WeakMap<BrowserContext, string>();

/**
 * The access token the live web app in [window] last sent our API (GENFLOWLY_API_ORIGIN), read off
 * its own calls: its Auth0 SDK keeps tokens in memory only, where no storage or script of the
 * test's reaches them. Empty before the page's first call.
 */
export function sentBearer(window: Page): string {
  return sentBearers.get(window.context()) ?? '';
}

/** Records the bearer of every call the app's pages make to [apiOrigin], from the first one. */
function recordSentBearers(app: ElectronApplication, apiOrigin: string): void {
  const context = app.context();
  context.on('request', (request) => {
    if (new URL(request.url()).origin !== apiOrigin) return;
    void request.allHeaders().then((headers) => {
      const bearer = /^Bearer (.+)$/.exec(headers.authorization ?? '')?.[1];
      if (bearer) sentBearers.set(context, bearer);
    }, () => undefined);
  });
}

/**
 * CI mode never runs a real coding CLI: whatever this Mac has, each one is a path with nothing
 * there unless a test points it at the fake CLI. Even asking OpenCode for its models writes to the
 * person's own database.
 */
export const NO_CLI_ENV: Record<string, string> = {
  GENFLOWLY_CLI_PATH_CLAUDE_CODE: path.join(os.tmpdir(), 'no-claude-code-in-ci-mode'),
  GENFLOWLY_CLI_PATH_CODEX: path.join(os.tmpdir(), 'no-codex-in-ci-mode'),
  GENFLOWLY_CLI_PATH_OPENCODE: path.join(os.tmpdir(), 'no-opencode-in-ci-mode'),
};

/** Claude Code as the fake CLI, answering its version and a signed-in status from the recorded fixtures. */
export const FAKE_CLAUDE_CODE_ENV: Record<string, string> = {
  ...NO_CLI_ENV,
  GENFLOWLY_CLI_PATH_CLAUDE_CODE: FAKE_CLI_PATH,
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
  ...NO_CLI_ENV,
  GENFLOWLY_CLI_PATH_CODEX: FAKE_CLI_PATH,
  FAKE_CLI_ANSWERS: JSON.stringify({
    '--version': fixturePath('codex', 'version'),
    'login status': fixturePath('codex', 'auth-signed-in'),
  }),
};

/** This checkout's engine source, for the specs that run the real sidecar (realEngineEnv). */
export const ENGINE_SOURCE = path.join(APP_DIR, '..', 'genai-engine');

/**
 * The env that runs the real sidecar from this checkout's genai-engine (the app's source mode,
 * src/engine/app.ts sourceEngine): its interpreter is GENFLOWLY_ENGINE_PYTHON, else the tree's
 * .venv-mac. With E2E_ENGINE_TREE, a built engine tree instead. Null when there is neither: the spec skips then.
 */
export function realEngineEnv(): Record<string, string> | null {
  // A built engine tree (scripts/engine/build.js) instead, run as a package is: its own interpreter, under its Seatbelt profile.
  const tree = process.env.E2E_ENGINE_TREE;
  if (tree) return { GENFLOWLY_TEST_ENGINE_DIR: tree, GENFLOWLY_TEST_ENGINE_VERSION: fs.readFileSync(path.join(tree, 'hosts', 'mac', 'VERSION'), 'utf8').trim() };
  const python = process.env.GENFLOWLY_ENGINE_PYTHON || path.join(ENGINE_SOURCE, '.venv-mac', 'bin', 'python');
  if (!fs.existsSync(python)) return null;
  return { GENFLOWLY_ENGINE_SOURCE: ENGINE_SOURCE, GENFLOWLY_ENGINE_PYTHON: python };
}

export interface LaunchedApp {
  app: ElectronApplication;
  window: Page;
  userDataDir: string;
}

/**
 * The test's launches, and the temp profiles launchApp made for them, for closeApp to clean up. The
 * app's process is kept as launched: Playwright's handle to it is gone once the app is closed.
 */
const launches: { profile: string; app?: ElectronApplication; process?: ChildProcess }[] = [];
const tempProfiles = new Set<string>();

/**
 * Starts the built app, hidden (UA-466): no window on screen, no Dock icon, no menu bar item, so
 * a run on a Mac someone is working at is never seen. GENFLOWLY_VISIBLE=1 shows it, for a person
 * watching. In CI mode pass the fake server's page as startUrl.
 */
export async function launchApp(
  options: { startUrl?: string; userDataDir?: string; env?: Record<string, string>; systemColorScheme?: boolean; profileFiles?: Record<string, unknown> } = {},
): Promise<LaunchedApp> {
  const userDataDir = options.userDataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-e2e-'));
  if (!options.userDataDir) tempProfiles.add(userDataDir);
  // What the person chose on this Mac before, such as the local servers they always allow: JSON files in the profile.
  for (const [name, value] of Object.entries(options.profileFiles ?? {})) {
    fs.writeFileSync(path.join(userDataDir, name), JSON.stringify(value), { mode: 0o600 });
  }
  const launch: (typeof launches)[number] = { profile: userDataDir };
  launches.push(launch);
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    GENFLOWLY_USER_DATA_DIR: userDataDir,
    ...harnessEnv(process.env),
    ...(!LIVE && NO_CLI_ENV),
    ...(options.startUrl && { ...FAKE_CLAUDE_CODE_ENV, ...CLEAN_SHELL_ENV }),
    // Someone is at this Mac to answer the run's dialogs, whoever is using it while the suite runs.
    GENFLOWLY_TEST_ATTENDED: '1',
    // The repo's engine pin is never downloaded under test: a spec runs a sidecar only when it names one (GENFLOWLY_TEST_ENGINE_DIR, realEngineEnv).
    GENFLOWLY_TEST_NO_ENGINE: '1',
    ...options.env,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  // The real sidecar runs only for the specs that ask for it (realEngineEnv), never from the shell's env.
  for (const name of ['GENFLOWLY_ENGINE_SOURCE', 'GENFLOWLY_ENGINE_PYTHON']) if (!options.env?.[name]) delete env[name];
  if (options.startUrl) env.GENFLOWLY_TEST_START_URL = options.startUrl;
  // Playwright emulates a light prefers-color-scheme on every page unless told not to: a test of the
  // app's own appearance asks for the system's, so the page sees nativeTheme as a person does (UA-521).
  const app = await electron.launch({ args: [APP_DIR], env, ...(options.systemColorScheme && { colorScheme: null }) });
  launch.app = app;
  launch.process = app.process();
  if (LIVE && options.env?.GENFLOWLY_API_ORIGIN) recordSentBearers(app, new URL(options.env.GENFLOWLY_API_ORIGIN).origin);
  const window = await app.firstWindow();
  return { app, window, userDataDir };
}

/**
 * How long the app may take to quit after a test. Idle it takes under 1 s. On a busy Mac, Electron's
 * exit waits for its GPU and utility processes to end and for macOS's analytics daemon to answer:
 * mostly 10 to 30 s at load averages of 50 to 500, but 50 to 80 s a few times.
 */
export const QUIT_MS = 120_000;
/** How long Playwright may take to see a killed app gone. */
const KILLED_MS = 10_000;

/** Whether the promise settles within ms. */
async function settlesWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<false>((resolve) => { timer = setTimeout(resolve, ms, false); });
  return Promise.race([promise.then(() => true, () => true), late]).finally(() => clearTimeout(timer));
}

/** What still runs in the app's process group: the app leads it, and what it starts joins it. */
function processesOf(pid: number): string {
  return execFileSync('ps', ['-A', '-o', 'pid=,ppid=,pgid=,stat=,etime=,command=']).toString().split('\n')
    .filter((line) => line.trim().split(/\s+/)[2] === String(pid)).join('\n');
}

/** Whether a process has ended. */
function exited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/**
 * After a test: quits its app, and any other it launched and left running, then deletes what they
 * left in the temp folder (see removeLeftovers), even when the test failed.
 */
export async function closeApp(app: ElectronApplication | undefined): Promise<void> {
  const info = test.info();
  try {
    const running = launches.filter((launch) => launch.app && launch.process && !exited(launch.process)).map((launch) => launch.app!);
    if (app && !launches.some((launch) => launch.app === app)) running.push(app);
    for (const left of running) await quit(left, info);
  } finally {
    await removeLeftovers(info);
  }
}

/**
 * Quits the app in time of its own: the after-hook's limit grows by QUIT_MS, whatever the test
 * used. An app still running after QUIT_MS is killed with its process group, so the next test
 * starts clean, and the test fails: quitting is the app's to do.
 */
async function quit(app: ElectronApplication, info: TestInfo): Promise<void> {
  info.setTimeout(info.timeout + QUIT_MS + KILLED_MS);
  const started = Date.now();
  const closing = app.close();
  const quit = await settlesWithin(closing, QUIT_MS);
  const tookMs = Date.now() - started;
  info.annotations.push({ type: 'quit', description: `${tookMs} ms` });
  if (!quit) {
    const pid = app.process().pid!;
    await info.attach('still running.txt', { body: processesOf(pid), contentType: 'text/plain' });
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // Gone already.
    }
    await settlesWithin(closing, KILLED_MS);
  }
  // Soft, so the rest of the after-hook still runs.
  expect.soft(tookMs, `the app quits within ${QUIT_MS / 1000} s`).toBeLessThan(QUIT_MS);
}

/**
 * Deletes the temp profiles launchApp made for the test, and its apps' run folders, once the apps
 * are gone. With E2E_KEEP_PROFILE set, a failed test's stay, named in an attachment, for a look.
 * A profile given to launchApp, such as live mode's, is never deleted.
 */
async function removeLeftovers(info: TestInfo): Promise<void> {
  const done = launches.splice(0);
  const profiles = [...tempProfiles];
  tempProfiles.clear();
  const folders = [
    ...done.flatMap((launch) => (launch.process ? runFolders(runnerIdOf(launch.profile), launch.process.pid) : [])).map((name) => path.join(os.tmpdir(), name)),
    ...profiles,
  ];
  if (process.env.E2E_KEEP_PROFILE && (info.status !== info.expectedStatus || info.errors.length > 0)) {
    await info.attach('kept folders.txt', { body: folders.join('\n'), contentType: 'text/plain' });
    return;
  }
  for (const folder of folders) fs.rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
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

/** Clicks an item of the app's menu, found by its id, as a person choosing it would. */
export async function clickMenuItem(app: ElectronApplication, id: string): Promise<void> {
  await app.evaluate(({ Menu }, itemId) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById(itemId);
    if (!item) throw new Error(`no menu item ${itemId}`);
    item.click();
  }, id);
}

/** Which of these app menu items carry a tick, in the order given (UA-521). */
export async function tickedMenuItems(app: ElectronApplication, ids: readonly string[]): Promise<string[]> {
  return app.evaluate(({ Menu }, itemIds) => itemIds.filter((id) => Menu.getApplicationMenu()?.getMenuItemById(id)?.checked === true), [...ids]);
}

/** The labels of the items of the app menu's submenu with this label, such as Go. */
export async function menuLabels(app: ElectronApplication, menuLabel: string): Promise<string[]> {
  return app.evaluate(({ Menu }, label) => {
    const menu = Menu.getApplicationMenu()?.items.find((item) => item.label === label);
    if (!menu?.submenu) throw new Error(`no menu ${label}`);
    return menu.submenu.items.filter((item) => item.type !== 'separator').map((item) => item.label);
  }, menuLabel);
}

/** The app's window with this title, once it is open; the marks that keep a name's direction to itself (page.ts `named`) don't count. */
export async function windowTitled(app: ElectronApplication, title: string, timeout = 15_000): Promise<Page> {
  let found: Page | undefined;
  await expect.poll(async () => {
    for (const page of app.windows()) if ((await page.title().catch(() => '')).replace(/[\u2068\u2069]/g, '') === title) found = page;
    return !!found;
  }, { timeout }).toBe(true);
  return found!;
}

/**
 * From launch to the runner claiming a queued job: the window, the page's call that signs the
 * runner in, its CLI checks and the first jobs/next. Idle this takes 1 to 5 s.
 */
export const CLAIM_MS = 30_000;
/** From the claim to the run dialog: the CLI's checks again and the workspace folder. Idle, under 1 s. */
export const DIALOG_MS = 20_000;
/**
 * From the claim, or from answering the run dialog, to the job's end: the CLI's checks, git before
 * and after, the MCP setup and the recording's own waits, up to 12.8 s (OpenCode's edit-files).
 * Idle this takes 2 to 15 s. At a load average of 300, OpenCode's happy path (10.4 s of recorded
 * waits, 12 s idle) took 28 to 35 s: the runner's work before and after the CLI (git, the MCP
 * setup, the report) went from under 1 s to 7 to 10 s each, OpenCode's own start and end from
 * 0.2 s to 2 s.
 */
export const JOB_RUN_MS = 90_000;
/** A test with one job: launch and the claim, the run dialog, the run, and the test's own checks. */
export const JOB_TEST_MS = CLAIM_MS + DIALOG_MS + JOB_RUN_MS + 25_000;

/** What's left of `ms` counted from `from`; at least 1 ms, as expect.poll reads 0 as no limit. */
function left(from: number, ms: number): number {
  return Math.max(from + ms - Date.now(), 1);
}

/**
 * What's left of `ms` counted from when the fake server handed the job to the runner, once it has.
 * Launch and connect count against CLAIM_MS instead, so a busy Mac's slow start isn't the job's.
 */
export async function sinceClaim(job: FakeJob, ms = JOB_RUN_MS): Promise<number> {
  await expect.poll(() => job.claimedAt, { timeout: CLAIM_MS, message: `the runner claims ${job.job.jobId}` }).toBeDefined();
  return left(job.claimedAt!, ms);
}

/**
 * Waits for the job to end with this status, within JOB_RUN_MS of the claim, or of `answeredAt` when
 * the test answered the job's run dialog then.
 */
export async function jobEnded(job: FakeJob, status: FakeJob['status'], answeredAt?: number): Promise<void> {
  const timeout = answeredAt ? left(answeredAt, JOB_RUN_MS) : await sinceClaim(job);
  try {
    await expect.poll(() => job.status, { timeout, message: `${job.job.jobId} ends ${status}` }).toBe(status);
  } catch (error) {
    // How far it got: what the runner sent for it.
    await test.info().attach(`${job.job.jobId}.json`, { body: JSON.stringify({ ...job, job: undefined }, null, 2), contentType: 'application/json' });
    throw error;
  }
}

/**
 * A profile in which the person chose `level`, and ticked `servers` (`kind:id`), for chat C1 in
 * `folder` on this Mac before (UA-689), so a job whose saved level is at most that runs without the
 * run dialog, with those of its servers.
 */
export function chosenLevel(folder: string, level: 'read' | 'edit' | 'edit_and_run' = 'edit', servers: string[] = []): Record<string, unknown> {
  return { [LOCAL_LEVELS_FILE]: { version: 1, folders: { [folder]: { 'chat:C1': { level, servers } } } } };
}

/** Scrolls what a dialog asks about to its end, as the person has to before they can allow it (UA-803). */
export async function readToEnd(dialog: Page): Promise<void> {
  await dialog.locator('.read').evaluate((part) => { part.scrollTop = part.scrollHeight; });
}

/** Presses Run once all of what the run dialog asks about was scrolled into view: with a picked instruction it is more than one window. */
export async function pressRun(dialog: Page): Promise<void> {
  await goOn(dialog, 'Run');
}

/** Presses the button that goes on, `name`, once a dialog's end was seen and a press counts. */
export async function goOn(dialog: Page, name: string): Promise<void> {
  await readToEnd(dialog);
  await dialog.getByRole('button', { name }).click();
}

/** Presses the button that refuses, once a press counts: the ones that allow are free no sooner (UA-803). Playwright waits forever after a press that the app ignored. */
export async function refuse(dialog: Page, button: 'Cancel' | 'Deny'): Promise<void> {
  await readToEnd(dialog);
  await expect(dialog.locator('button[data-hold]').first()).toBeEnabled({ timeout: DIALOG_MS });
  await dialog.getByRole('link', { name: button }).click();
}

/** The dialog that asks before a local MCP server's command line runs on this Mac (UA-681). */
export async function localServerDialog(app: ElectronApplication, name: string, timeout = DIALOG_MS): Promise<Page> {
  const dialog = await windowTitled(app, LOCAL_SERVER_TITLE, timeout);
  await expect(dialog.getByText(name, { exact: true })).toBeVisible();
  return dialog;
}

/** The dialog that asks for a local MCP server's secret, naming both. */
export async function secretDialog(app: ElectronApplication, name: string, server: string): Promise<Page> {
  const dialog = await windowTitled(app, SECRET_TITLE);
  for (const text of [name, server]) await expect(dialog.getByText(text, { exact: true })).toBeVisible();
  return dialog;
}

/** The job's run dialog, within DIALOG_MS of the claim. */
export async function runDialog(app: ElectronApplication, job: FakeJob, title: string): Promise<Page> {
  return windowTitled(app, title, await sinceClaim(job, DIALOG_MS));
}

/**
 * On a failure, keeps a screenshot of the window with the test's results. A hidden window (UA-466)
 * may give the renderer no frame to capture, so the wait is short.
 */
export async function screenshotOnFailure(window: Page | undefined, testInfo: TestInfo): Promise<void> {
  if (!window || testInfo.status === testInfo.expectedStatus) return;
  try {
    await window.screenshot({ path: testInfo.outputPath('failure.png'), timeout: 5_000 });
  } catch {
    // The window may already be gone.
  }
}

interface RunnerProbe {
  __unbiaseRunner?: {
    state(): { kind: string };
    label(): string;
    logs: string;
    hidden: boolean;
    windowVisible(): boolean | null;
    screenshot(file: string): Promise<{ width: number; height: number; visible: boolean; captured: boolean }>;
  };
}

/** The runner's state and its menu bar line, read in the app's main process. */
export async function runnerState(app: ElectronApplication): Promise<{ kind: string; label: string; logs: string }> {
  return app.evaluate(() => {
    const probe = (globalThis as unknown as RunnerProbe).__unbiaseRunner!;
    return { kind: probe.state().kind, label: probe.label(), logs: probe.logs };
  });
}

/** Whether the run is hidden, and whether the main window is on screen (null with no window). */
export async function windowPresence(app: ElectronApplication): Promise<{ hidden: boolean; visible: boolean | null }> {
  return app.evaluate(() => {
    const probe = (globalThis as unknown as RunnerProbe).__unbiaseRunner!;
    return { hidden: probe.hidden, visible: probe.windowVisible() };
  });
}

/** A picture of the main window's page, taken in the main process, so it works while the window is hidden. */
export async function screenshot(app: ElectronApplication, file: string): Promise<{ width: number; height: number; visible: boolean; captured: boolean }> {
  return app.evaluate((_electron, target) => (globalThis as unknown as RunnerProbe).__unbiaseRunner!.screenshot(target), file);
}

/**
 * Where a spec keeps the screenshots it takes on purpose: GENFLOWLY_SCREENSHOTS_DIR when set (a
 * person's folder on this Mac; they stay local, never on Linear), else the test's own output folder.
 */
export function screenshotsDir(testInfo: TestInfo): string {
  const dir = process.env.GENFLOWLY_SCREENSHOTS_DIR || testInfo.outputPath('screenshots');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * The run folders this app has in the temp folder: its MCP setups, named for its runner, and its
 * OpenCode homes, whose owner file holds its pid. Others there aren't its own: test:coverage, run
 * beside the suite, makes folders of both kinds.
 */
export function runFoldersOf(launched: LaunchedApp): string[] {
  const runnerId = runnerIdOf(launched.userDataDir);
  if (!runnerId) throw new Error(`no runner id in ${launched.userDataDir}`);
  return runFolders(runnerId, launched.app.process().pid);
}

/** The runner id in a profile's runner.json, if the app got as far as writing it. */
function runnerIdOf(userDataDir: string): string | null {
  try {
    return (JSON.parse(fs.readFileSync(path.join(userDataDir, 'runner.json'), 'utf8')) as { runnerId: string }).runnerId;
  } catch {
    return null;
  }
}

/** The names of the run folders of this runner (MCP setups) and of the app with this pid (OpenCode homes). */
function runFolders(runnerId: string | null, pid: number | undefined): string[] {
  const owner = (name: string) => {
    try {
      return fs.readFileSync(path.join(os.tmpdir(), name, 'owner'), 'utf8');
    } catch {
      return null;
    }
  };
  return fs.readdirSync(os.tmpdir()).filter((name) => (runnerId !== null && name.startsWith(`unbiase-mcp-${runnerId.slice(0, 8)}-`))
    || (pid !== undefined && name.startsWith('unbiase-opencode-') && owner(name) === String(pid)));
}

/**
 * Every file under a folder that contains the text, for checking a secret never reached disk: as UTF-8, and as
 * Chromium writes a page's storage, UTF-16LE. A running app's files come and go meanwhile.
 */
export function filesContaining(dir: string, text: string): string[] {
  const found: string[] = [];
  const contains = (file: string) => {
    try {
      const bytes = fs.readFileSync(file);
      return bytes.includes(text) || bytes.includes(Buffer.from(text, 'utf16le'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  };
  const walk = (folder: string) => {
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && contains(full)) found.push(full);
    }
  };
  walk(dir);
  return found;
}
