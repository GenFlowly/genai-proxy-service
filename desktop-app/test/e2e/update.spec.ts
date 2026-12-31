import { ElectronApplication, expect, test } from '@playwright/test';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { version as VERSION } from '../../package.json';
import type { UpdateState } from '../../src/main/updater';
import { FakeHome, layClaudeCodeHome } from '../agent-data/fakeHomes';
import { fixturePath } from '../fake-cli/fakeCli';
import { contractJob, FAKE_ZIP_BYTES, FakeServer } from '../fake-server/fakeServer';
import {
  chosenLevel, CLAIM_MS, clickMenuItem, closeApp, JOB_TEST_MS, launchApp, LaunchedApp, LIVE, runnerState, screenshotOnFailure, sinceClaim, windowTitled,
} from './app';
import { bridge, BridgePage, clickTray, heard, listen, trayMenu, updateKind, updates } from './updates';

/** A release after this build's version, whatever package.json says now, and one after that. */
const NEXT = VERSION.replace(/\d+$/, (patch) => String(Number(patch) + 1));
const AFTER_NEXT = VERSION.replace(/\d+$/, (patch) => String(Number(patch) + 2));
/** The fake updater, and the first check soon after launch instead of 30 s. */
const FAKE_UPDATER = { GENFLOWLY_TEST_UPDATER: 'fake', GENFLOWLY_TEST_UPDATE_DELAY_MS: '300' };
/** The fake updater with no check of its own during the test: the page asks for one. */
const PAGE_CHECKS = { GENFLOWLY_TEST_UPDATER: 'fake', GENFLOWLY_TEST_UPDATE_DELAY_MS: '600000' };

/** The feed the app serves Squirrel from this Mac: 127.0.0.1, a port of the system's choosing, a path of its own. */
const LOCAL_FEED = expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/feed\.json$/);

/** The downloading states among these, as what they said of the download. */
function downloads(states: UpdateState[]): { received: number; total: number | null; verifying: boolean }[] {
  return states.flatMap((state) => (state.kind === 'downloading' ? [state.progress] : state.kind === 'update-required' && state.progress ? [state.progress] : []));
}

/** A download seen whole: from nothing, through growing counts of the zip's bytes, to all of them, then Squirrel's check. */
function expectWholeDownload(progress: { received: number; total: number | null; verifying: boolean }[]): void {
  expect(progress[0]).toEqual({ received: 0, total: null, verifying: false });
  expect(progress.at(-1)).toEqual({ received: FAKE_ZIP_BYTES, total: FAKE_ZIP_BYTES, verifying: true });
  const counted = progress.slice(1, -1);
  expect(counted.length).toBeGreaterThanOrEqual(2);
  for (const [i, step] of counted.entries()) {
    expect(step.total).toBe(FAKE_ZIP_BYTES);
    expect(step.verifying).toBe(false);
    if (i > 0) expect(step.received).toBeGreaterThan(counted[i - 1].received);
  }
}

/** An item of the app menu, by its id: its label and whether it can be chosen, or null when there's none. */
function appMenuItem(app: ElectronApplication, id: string): Promise<{ label: string; enabled: boolean } | null> {
  return app.evaluate(({ Menu }, itemId) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById(itemId);
    return item ? { label: item.label, enabled: item.enabled } : null;
  }, id);
}

/** Whether a process started with this text in its arguments is still running. */
function processRunning(marker: string): boolean {
  try {
    return execFileSync('pgrep', ['-f', marker]).toString().trim() !== '';
  } catch {
    return false;
  }
}

async function windowOpen(app: ElectronApplication, title: string): Promise<boolean> {
  for (const page of app.windows()) if ((await page.title().catch(() => '')) === title) return true;
  return false;
}

function gitRepo(): string {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-ws-')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: folder });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(folder, 'README.md'), '# Demo\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
  return folder;
}

const SAVED_FOR_CHAT = { level: 'edit', source: 'chat', conversationId: 'C1', projectId: 'P1', agentId: null };
const SETTINGS = { agent: 'claude-code', workspace: 'demo', stepName: 'Fix the build', agentName: 'Site fixer' };

test.describe('Updates, CI mode', () => {
  test.skip(LIVE, 'CI mode only');

  let server: FakeServer;
  let launched: LaunchedApp | undefined;
  let repo: string | undefined;
  let home: FakeHome | undefined;

  test.beforeEach(async () => {
    server = await new FakeServer().start();
  });

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
    await closeApp(launched?.app);
    launched = undefined;
    await server.stop();
    if (repo) fs.rmSync(repo, { recursive: true, force: true });
    repo = undefined;
    home?.remove();
    home = undefined;
  });

  test('a newer release shows in both menus soon after launch, and nothing is downloaded before Update', async () => {
    server.publishRelease({ currentRelease: NEXT, notes: 'Faster runs.' });
    launched = await launchApp({ startUrl: `${server.url}/`, env: FAKE_UPDATER });
    const { app } = launched;
    await expect.poll(() => updateKind(app), { timeout: 15_000 }).toBe('available');
    expect((await updates(app)).state).toEqual({ kind: 'available', currentVersion: VERSION, version: NEXT, notes: 'Faster runs.', dismissed: false });
    // The app menu's one update item says so in place of Check for Updates…; the menu bar's keeps its own line.
    expect(await appMenuItem(app, 'check-for-updates')).toBeNull();
    expect(await appMenuItem(app, 'update')).toEqual({ label: `Update Available: ${NEXT}…`, enabled: true });
    const tray = await trayMenu(app);
    expect(tray.items.find((item) => item.id === 'update')).toEqual({ id: 'update', label: `Update to ${NEXT}…`, enabled: true });
    expect(tray.items.find((item) => item.id === 'update-state')?.label).toBe(`Update available: ${NEXT}`);
    expect(tray.toolTip).toContain(`Update available: ${NEXT}`);
    expect(server.requestsTo('/api/v1/desktop/releases').length).toBeGreaterThanOrEqual(1);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect((await updates(app)).calls).toEqual({ setFeedURL: [], checkForUpdates: 0, quitAndInstall: 0 });
  });

  test('Update to… downloads; Restart to Update restarts (the fake records quitAndInstall)', async () => {
    server.publishRelease({ currentRelease: NEXT });
    launched = await launchApp({ startUrl: `${server.url}/`, env: FAKE_UPDATER });
    const { app } = launched;
    await expect.poll(() => updateKind(app), { timeout: 15_000 }).toBe('available');
    await clickMenuItem(app, 'update');
    await expect.poll(() => updateKind(app)).toBe('downloading');
    const item = await appMenuItem(app, 'update');
    expect(item?.enabled).toBe(false);
    expect(item?.label).toMatch(new RegExp(`^(Downloading ${NEXT.replace(/\./g, '\\.')}…( \\d+%)?|Preparing ${NEXT.replace(/\./g, '\\.')}…)$`));
    await expect.poll(() => updateKind(app)).toBe('ready');
    expect(await appMenuItem(app, 'update')).toEqual({ label: 'Restart to Update', enabled: true });
    expect((await updates(app)).calls).toEqual({ setFeedURL: [{ url: LOCAL_FEED, serverType: 'json' }], checkForUpdates: 1, quitAndInstall: 0 });
    expect(server.requests.filter((r) => r.path === `/api/v1/desktop/releases/${NEXT}/zip`)).toHaveLength(1);
    await clickTray(app, 'update');
    await expect.poll(async () => (await updates(app)).calls.quitAndInstall).toBe(1);
    const log = fs.readFileSync(path.join((await runnerState(app)).logs, 'runner.log'), 'utf8');
    expect(log).toContain('"event":"update download started"');
    expect(log).toContain('"event":"update downloaded"');
    expect(log).toContain('"event":"update installing"');
    expect(log).not.toContain('/api/v1/desktop/releases');
    expect(log).not.toContain('127.0.0.1');
    expect(log).not.toContain('"progress"');
  });

  test('a release published while one waits: Restart to Update downloads that one first and restarts into it', async () => {
    server.publishRelease({ currentRelease: NEXT });
    launched = await launchApp({ startUrl: `${server.url}/`, env: FAKE_UPDATER });
    const { app } = launched;
    await expect.poll(() => updateKind(app), { timeout: 15_000 }).toBe('available');
    await clickMenuItem(app, 'update');
    await expect.poll(() => updateKind(app)).toBe('ready');
    server.publishRelease({ currentRelease: AFTER_NEXT });
    await clickTray(app, 'update');
    await expect.poll(async () => (await updates(app)).calls.quitAndInstall).toBe(1);
    const { state, calls } = await updates(app);
    expect(state).toMatchObject({ kind: 'ready', version: AFTER_NEXT });
    expect(calls).toEqual({ setFeedURL: [{ url: LOCAL_FEED, serverType: 'json' }], checkForUpdates: 2, quitAndInstall: 1 });
    expect(server.requests.filter((r) => r.path === `/api/v1/desktop/releases/${AFTER_NEXT}/zip`)).toHaveLength(1);
    const log = fs.readFileSync(path.join((await runnerState(app)).logs, 'runner.log'), 'utf8');
    expect(log).toContain(`"event":"update overtaken","version":"${NEXT}","by":"${AFTER_NEXT}"`);
    expect(log).toContain(`"event":"update installing","version":"${AFTER_NEXT}"`);
    expect(log).not.toContain(`"event":"update installing","version":"${NEXT}"`);
  });

  test('the page hears every change over the bridge and drives the updater: Not now, Check, Update, Restart', async () => {
    server.publishRelease({ currentRelease: NEXT, notes: 'Faster runs.' });
    launched = await launchApp({ startUrl: `${server.url}/`, env: PAGE_CHECKS });
    const { app, window } = launched;
    await expect(window).toHaveTitle('Stub');
    await listen(window);
    // A second listener that stops listening: it hears nothing after.
    await window.evaluate(() => {
      const w = window as unknown as BridgePage;
      w.__later = [];
      w.__stopLater = w.unbiaseCode.onUpdate((state: UpdateState) => w.__later.push(state)) as () => void;
    });
    expect(await bridge(window, 'updateState')).toEqual({ kind: 'idle', currentVersion: VERSION });

    await bridge(window, 'updateAction', 'check');
    const available = { kind: 'available', currentVersion: VERSION, version: NEXT, notes: 'Faster runs.', dismissed: false };
    await expect.poll(() => heard(window)).toEqual([available]);
    await window.evaluate(() => (window as unknown as BridgePage).__stopLater());

    await bridge(window, 'updateAction', 'later');
    expect(await bridge(window, 'updateState')).toEqual({ ...available, dismissed: true });
    expect(await appMenuItem(app, 'update')).toEqual({ label: `Update Available: ${NEXT}…`, enabled: true });
    expect((await trayMenu(app)).items.find((item) => item.id === 'update')?.label).toBe(`Update to ${NEXT}…`);
    expect((await updates(app)).calls).toEqual({ setFeedURL: [], checkForUpdates: 0, quitAndInstall: 0 });

    await bridge(window, 'updateAction', 'check');
    expect(await bridge(window, 'updateState')).toEqual(available);
    await bridge(window, 'updateAction', 'update');
    await expect.poll(async () => (await heard(window)).at(-1)?.kind).toBe('ready');
    await bridge(window, 'updateAction', 'restart');
    await expect.poll(async () => (await updates(app)).calls.quitAndInstall).toBe(1);
    const all = await heard(window);
    expect(all.slice(0, 3)).toEqual([available, { ...available, dismissed: true }, available]);
    expect(all.at(-1)).toEqual({ kind: 'ready', currentVersion: VERSION, version: NEXT, afterJob: false, afterImport: false, onQuit: false });
    const downloading = all.slice(3, -1);
    expect(downloading.every((state) => state.kind === 'downloading' && state.currentVersion === VERSION && state.version === NEXT)).toBe(true);
    expectWholeDownload(downloads(downloading));
    expect(await window.evaluate(() => (window as unknown as BridgePage).__later)).toEqual([available]);
    await expect(bridge(window, 'updateAction', 'quit')).rejects.toThrow('Not an update action.');
    await expect(bridge(window, 'updateAction', { action: 'restart' })).rejects.toThrow('Not an update action.');
  });

  test('Check for Updates… with nothing new tells the page once; the state then reads idle', async () => {
    launched = await launchApp({ startUrl: `${server.url}/`, env: PAGE_CHECKS });
    const { app, window } = launched;
    await expect(window).toHaveTitle('Stub');
    await listen(window);
    await clickMenuItem(app, 'check-for-updates');
    await expect.poll(() => heard(window)).toEqual([{ kind: 'up-to-date', currentVersion: VERSION }]);
    expect(await bridge(window, 'updateState')).toEqual({ kind: 'idle', currentVersion: VERSION });
    expect(await appMenuItem(app, 'update')).toBeNull();
    expect(await appMenuItem(app, 'check-for-updates')).toEqual({ label: 'Check for Updates…', enabled: true });
  });

  test("a zip that doesn't match the feed's SHA-256, or a feed that gives none, is a failed update Squirrel never gets (UA-711)", async () => {
    server.publishRelease({ currentRelease: NEXT, sha256: 'f'.repeat(64) });
    launched = await launchApp({ startUrl: `${server.url}/`, env: PAGE_CHECKS });
    const { app, window } = launched;
    await expect(window).toHaveTitle('Stub');
    await bridge(window, 'updateAction', 'check');
    await bridge(window, 'updateAction', 'update');
    await expect.poll(async () => (await updates(app)).state).toEqual({ kind: 'failed', currentVersion: VERSION, version: NEXT, dismissed: false });
    expect(server.requestsTo(`/api/v1/desktop/releases/${NEXT}/zip`)).toHaveLength(1);
    expect((await updates(app)).calls.setFeedURL).toEqual([]);
    expect((await updates(app)).calls.checkForUpdates).toBe(0);
    expect(fs.existsSync(path.join(launched.userDataDir, 'updates'))).toBe(false);

    // A feed with no SHA-256: nothing is even downloaded.
    server.publishRelease({ currentRelease: NEXT, sha256: null });
    await clickMenuItem(app, 'update');
    await expect.poll(() => updateKind(app)).toBe('failed');
    expect(server.requestsTo(`/api/v1/desktop/releases/${NEXT}/zip`)).toHaveLength(1);
    expect((await updates(app)).calls.checkForUpdates).toBe(0);
    const log = fs.readFileSync(path.join((await runnerState(app)).logs, 'runner.log'), 'utf8');
    expect(log).toMatch(/"event":"update failed".*"error":"DigestMismatch at /);
    expect(log).toMatch(/"event":"update failed".*"error":"Error \(FEED_WITHOUT_DIGEST\) at /);

    // The release as published by the release script: it downloads and goes to Squirrel.
    server.publishRelease({ currentRelease: NEXT });
    await clickMenuItem(app, 'update');
    await expect.poll(async () => (await updates(app)).calls.checkForUpdates).toBe(1);
  });

  test('a download that fails says so, and Retry tries again', async () => {
    server.publishRelease({ currentRelease: NEXT });
    launched = await launchApp({ startUrl: `${server.url}/`, env: { ...PAGE_CHECKS, GENFLOWLY_TEST_UPDATER: 'fake-fail' } });
    const { app, window } = launched;
    await expect(window).toHaveTitle('Stub');
    await bridge(window, 'updateAction', 'check');
    await bridge(window, 'updateAction', 'update');
    await expect.poll(async () => (await updates(app)).state).toEqual({ kind: 'failed', currentVersion: VERSION, version: NEXT, dismissed: false });
    expect(await appMenuItem(app, 'update')).toEqual({ label: `Retry the update to ${NEXT}…`, enabled: true });
    await clickMenuItem(app, 'update');
    await expect.poll(async () => (await updates(app)).calls.checkForUpdates).toBe(2);
    await expect.poll(() => updateKind(app)).toBe('failed');
    const log = fs.readFileSync(path.join((await runnerState(app)).logs, 'runner.log'), 'utf8');
    expect(log.match(/"event":"update failed"/g)).toHaveLength(2);
    expect(log).not.toContain('The fake download failed, as asked.');
  });

  test('Restart to Update during a coding job waits for the job, takes no new one, then restarts', async () => {
    test.setTimeout(JOB_TEST_MS);
    repo = gitRepo();
    server.publishRelease({ currentRelease: NEXT });
    const job = server.queueJob(contractJob({ jobId: 'job_e2e_update_wait', prompt: `update-wait-${Date.now()}`, preferences: SAVED_FOR_CHAT }, SETTINGS));
    launched = await launchApp({ startUrl: `${server.url}/`, env: { ...FAKE_UPDATER, FAKE_CLI_FIXTURE: fixturePath('claude-code', 'stopped'), GENFLOWLY_TEST_FOLDER: repo }, profileFiles: chosenLevel(repo) });
    const { app } = launched;
    // The context line comes first: recall is on by default (UA-477).
    await expect.poll(() => job.events.map((e) => `${e.type}:${e.status}`), { timeout: await sinceClaim(job) }).toEqual(['message:undefined', 'command:started']);
    await expect.poll(() => updateKind(app), { timeout: 15_000 }).toBe('available');
    await clickMenuItem(app, 'update');
    await expect.poll(() => updateKind(app)).toBe('ready');
    await clickMenuItem(app, 'update');
    await expect.poll(async () => (await updates(app)).state).toMatchObject({ kind: 'ready', afterJob: true, afterImport: false, onQuit: false });
    expect((await trayMenu(app)).items.find((item) => item.id === 'update-state')?.label).toBe(`Update ${NEXT} ready: restarts when the coding job ends`);
    const next = server.queueJob(contractJob({ jobId: 'job_e2e_update_next', preferences: SAVED_FOR_CHAT }, SETTINGS));
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect((await updates(app)).calls.quitAndInstall).toBe(0);
    expect(job.status).toBe('running');

    server.stopJob(job.job.jobId);
    await expect.poll(async () => (await updates(app)).calls.quitAndInstall, { timeout: 15_000 }).toBe(1);
    expect(next.status).toBe('queued');
  });

  test('Restart to Update during an agent data import waits for the import, then restarts, and the import ends whole', async () => {
    home = new FakeHome();
    layClaudeCodeHome(home);
    server.publishRelease({ currentRelease: NEXT });
    // The import starts from Settings, where the web app starts it (UA-719).
    launched = await launchApp({
      startUrl: `${server.url}/settings`,
      env: { ...FAKE_UPDATER, GENFLOWLY_AGENT_SOURCES_HOME: home.root, GENFLOWLY_TEST_IMPORT_DELAY_MS: '6000' },
    });
    const { app, window } = launched;
    const importStatus = async () => (await bridge(window, 'importStatus')) as { running: boolean; lastSummaries: { vendor: string; cancelled: boolean; errors: unknown[] }[] };
    await expect.poll(() => updateKind(app), { timeout: 15_000 }).toBe('available');
    await clickMenuItem(app, 'update');
    await expect.poll(() => updateKind(app)).toBe('ready');
    await bridge(window, 'importAgentData', ['claude-code']);
    expect((await importStatus()).running).toBe(true);

    await clickMenuItem(app, 'update');
    await expect.poll(async () => (await updates(app)).state).toMatchObject({ kind: 'ready', afterJob: false, afterImport: true, onQuit: false });
    expect((await trayMenu(app)).items.find((item) => item.id === 'update-state')?.label).toBe(`Update ${NEXT} ready: restarts when the import ends`);
    expect((await updates(app)).calls.quitAndInstall).toBe(0);

    await expect.poll(async () => (await updates(app)).calls.quitAndInstall, { timeout: 30_000 }).toBe(1);
    const status = await importStatus();
    expect(status.running).toBe(false);
    expect(status.lastSummaries).toEqual([expect.objectContaining({ vendor: 'claude-code', cancelled: false, errors: [] })]);
  });

  test("the server's 426: Update required in the menu bar, no jobs, and the dialog, whose Update and Restart downloads and restarts", async () => {
    server.publishRelease({ currentRelease: NEXT });
    server.requireUpdate({ minimumVersion: NEXT, currentRelease: NEXT });
    const queued = server.queueJob(contractJob({ jobId: 'job_e2e_required', preferences: SAVED_FOR_CHAT }, SETTINGS));
    launched = await launchApp({ startUrl: `${server.url}/`, env: PAGE_CHECKS });
    const { app, window } = launched;
    await expect.poll(async () => (await runnerState(app)).kind, { timeout: CLAIM_MS }).toBe('update-required');
    expect((await runnerState(app)).label).toBe('Update required');
    const dialog = await windowTitled(app, 'Update required');
    await expect(dialog.getByText(`Unbiase Code ${NEXT} or later is needed to run coding agents on this Mac. You have ${VERSION}.`)).toBeVisible();
    const tray = await trayMenu(app);
    expect(tray.items.slice(0, 7).map((item) => item.label)).toEqual([
      'Signed in as Test account', 'Log Out', 'separator', 'Update required', `Version ${NEXT} or later is needed to run coding agents`, 'separator', 'Update and Restart…',
    ]);
    expect(await appMenuItem(app, 'update')).toEqual({ label: 'Update and Restart…', enabled: true });
    expect(await bridge(window, 'updateState')).toEqual({
      kind: 'update-required', currentVersion: VERSION, minimumVersion: NEXT, version: NEXT, downloading: false, failed: false,
    });
    expect((await updates(app)).calls).toEqual({ setFeedURL: [], checkForUpdates: 0, quitAndInstall: 0 });

    await listen(window);
    await dialog.getByRole('button', { name: 'Update and Restart' }).click();
    await expect.poll(async () => (await updates(app)).calls.quitAndInstall).toBe(1);
    const all = await heard(window);
    const flags = all.map((state) => [state.kind, 'downloading' in state ? state.downloading : null] as const);
    expect(flags.filter((flag, i) => i === 0 || flag[0] !== flags[i - 1][0] || flag[1] !== flags[i - 1][1])).toEqual([['update-required', true], ['ready', null]]);
    expectWholeDownload(downloads(all));
    expect(queued.status).toBe('queued');
    expect(server.requests.some((r) => r.path.endsWith('/jobs/next'))).toBe(false);
  });

  test('Not now closes the dialog and leaves Update required; the web app works on; the runner comes back, still signed in, once the server takes this version', async () => {
    server.requireUpdate({ minimumVersion: NEXT });
    launched = await launchApp({ startUrl: `${server.url}/`, env: { ...PAGE_CHECKS, GENFLOWLY_TEST_UPDATE_RECHECK_MS: '2000' } });
    const { app, window } = launched;
    await expect.poll(async () => (await runnerState(app)).kind, { timeout: CLAIM_MS }).toBe('update-required');
    const dialog = await windowTitled(app, 'Update required');
    await dialog.getByRole('link', { name: 'Not now' }).click();
    await expect.poll(() => windowOpen(app, 'Update required')).toBe(false);
    expect((await runnerState(app)).label).toBe('Update required');
    expect(await window.evaluate(async () => (await fetch('/api/ping')).status)).toBe(200);
    expect((await updates(app)).calls).toEqual({ setFeedURL: [], checkForUpdates: 0, quitAndInstall: 0 });

    // The menus' Update and Restart… opens it again.
    await clickTray(app, 'update');
    const again = await windowTitled(app, 'Update required');
    await again.getByRole('link', { name: 'Not now' }).click();
    await expect.poll(() => windowOpen(app, 'Update required')).toBe(false);

    // The hourly try (2 s here) finds it still refused, then not.
    const registrations = server.runnerCalls().registrations.length;
    await expect.poll(() => server.runnerCalls().registrations.length, { timeout: 10_000 }).toBeGreaterThan(registrations);
    expect((await runnerState(app)).kind).toBe('update-required');
    server.requireUpdate(null);
    await expect.poll(async () => (await runnerState(app)).kind, { timeout: 15_000 }).toBe('connected');
    await expect.poll(() => updateKind(app)).toBe('idle');
    const log = fs.readFileSync(path.join((await runnerState(app)).logs, 'runner.log'), 'utf8');
    expect(log).toContain('"event":"update required"');
    expect(log).not.toContain('"event":"signed out"');
  });

  test('Update and Restart with a coding job running ends the job first, then restarts', async () => {
    test.setTimeout(JOB_TEST_MS);
    repo = gitRepo();
    server.publishRelease({ currentRelease: NEXT });
    const marker = `update-required-${Date.now()}`;
    const job = server.queueJob(contractJob({ jobId: 'job_e2e_update_required', prompt: marker, preferences: SAVED_FOR_CHAT }, SETTINGS));
    launched = await launchApp({ startUrl: `${server.url}/`, env: { ...PAGE_CHECKS, FAKE_CLI_FIXTURE: fixturePath('claude-code', 'stopped'), GENFLOWLY_TEST_FOLDER: repo }, profileFiles: chosenLevel(repo) });
    const { app } = launched;
    // The context line comes first: recall is on by default (UA-477).
    await expect.poll(() => job.events.map((e) => `${e.type}:${e.status}`), { timeout: await sinceClaim(job) }).toEqual(['message:undefined', 'command:started']);
    expect(processRunning(marker)).toBe(true);

    // The next heartbeat, every second while a job runs, is refused.
    server.requireUpdate({ minimumVersion: NEXT, currentRelease: NEXT });
    const dialog = await windowTitled(app, 'Update required');
    expect((await runnerState(app)).label).toBe('Update required');
    expect(processRunning(marker)).toBe(true);
    await dialog.getByRole('button', { name: 'Update and Restart' }).click();
    await expect.poll(async () => (await updates(app)).calls.quitAndInstall, { timeout: 15_000 }).toBe(1);
    expect(processRunning(marker)).toBe(false);
    const log = fs.readFileSync(path.join((await runnerState(app)).logs, 'runner.log'), 'utf8');
    expect(log).toContain('"event":"update: ending the coding job to restart"');
    expect(log).toContain('"code":"CODING_AGENT_STOPPED"');
  });

  test("a feed whose minimum is above this version shows the dialog before the server refuses anything", async () => {
    server.publishRelease({ currentRelease: NEXT, minimumVersion: NEXT, notes: 'Required.' });
    launched = await launchApp({ startUrl: `${server.url}/`, env: FAKE_UPDATER });
    const { app } = launched;
    const dialog = await windowTitled(app, 'Update required');
    await expect(dialog.getByText(`Unbiase Code ${NEXT} or later is needed to run coding agents on this Mac.`)).toBeVisible();
    expect((await updates(app)).state).toEqual({ kind: 'update-required', currentVersion: VERSION, minimumVersion: NEXT, version: NEXT, downloading: false, failed: false });
    await expect.poll(async () => (await runnerState(app)).kind, { timeout: CLAIM_MS }).toBe('connected');
    expect((await updates(app)).calls).toEqual({ setFeedURL: [], checkForUpdates: 0, quitAndInstall: 0 });
  });
});
