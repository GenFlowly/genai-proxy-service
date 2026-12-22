import { ElectronApplication, expect, test } from '@playwright/test';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { version as VERSION } from '../../package.json';
import type { UpdateState } from '../../src/main/updater';
import { fixturePath } from '../fake-cli/fakeCli';
import { contractJob, FakeServer } from '../fake-server/fakeServer';
import { clickMenuItem, closeApp, JOB_TEST_MS, launchApp, LaunchedApp, LIVE, runnerState, screenshotOnFailure, sinceClaim } from './app';

/** A release after this build's version, whatever package.json says now. */
const NEXT = VERSION.replace(/\d+$/, (patch) => String(Number(patch) + 1));
/** The fake updater, and the first check soon after launch instead of 30 s. */
const FAKE_UPDATER = { GENFLOWLY_TEST_UPDATER: 'fake', GENFLOWLY_TEST_UPDATE_DELAY_MS: '300' };

interface FakeCalls {
  setFeedURL: { url: string; serverType: string }[];
  checkForUpdates: number;
  quitAndInstall: number;
}

interface UpdateProbe {
  __unbiaseRunner?: {
    updates(): { state: UpdateState; calls: FakeCalls | null };
    tray(): { toolTip: string; items: { id: string | null; label: string | null; enabled: boolean }[] };
    clickTray(id: string): void;
  };
}

function updates(app: ElectronApplication): Promise<{ state: UpdateState; calls: FakeCalls }> {
  return app.evaluate(() => (globalThis as unknown as UpdateProbe).__unbiaseRunner!.updates()) as Promise<{ state: UpdateState; calls: FakeCalls }>;
}

async function updateKind(app: ElectronApplication): Promise<string> {
  return (await updates(app)).state.kind;
}

/** The menu bar's menu as it reads now. */
function trayMenu(app: ElectronApplication): Promise<ReturnType<NonNullable<UpdateProbe['__unbiaseRunner']>['tray']>> {
  return app.evaluate(() => (globalThis as unknown as UpdateProbe).__unbiaseRunner!.tray());
}

function clickTray(app: ElectronApplication, id: string): Promise<void> {
  return app.evaluate((_electron, itemId) => (globalThis as unknown as UpdateProbe).__unbiaseRunner!.clickTray(itemId), id);
}

/** An item of the app menu, by its id: its label and whether it can be chosen, or null when there's none. */
function appMenuItem(app: ElectronApplication, id: string): Promise<{ label: string; enabled: boolean } | null> {
  return app.evaluate(({ Menu }, itemId) => {
    const item = Menu.getApplicationMenu()?.getMenuItemById(itemId);
    return item ? { label: item.label, enabled: item.enabled } : null;
  }, id);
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
  });

  test('a newer release shows in both menus soon after launch, and nothing is downloaded before Update', async () => {
    server.publishRelease({ currentRelease: NEXT, notes: 'Faster runs.' });
    launched = await launchApp({ startUrl: `${server.url}/`, env: FAKE_UPDATER });
    const { app } = launched;
    await expect.poll(() => updateKind(app), { timeout: 15_000 }).toBe('available');
    expect((await updates(app)).state).toEqual({ kind: 'available', currentVersion: VERSION, version: NEXT, notes: 'Faster runs.', dismissed: false });
    expect(await appMenuItem(app, 'check-for-updates')).toEqual({ label: 'Check for Updates…', enabled: true });
    expect(await appMenuItem(app, 'update')).toEqual({ label: `Update to ${NEXT}…`, enabled: true });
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
    expect(await appMenuItem(app, 'update')).toEqual({ label: `Downloading ${NEXT}…`, enabled: false });
    await expect.poll(() => updateKind(app)).toBe('ready');
    expect(await appMenuItem(app, 'update')).toEqual({ label: 'Restart to Update', enabled: true });
    expect((await updates(app)).calls).toEqual({
      setFeedURL: [{ url: `${server.url}/api/v1/desktop/releases`, serverType: 'json' }], checkForUpdates: 1, quitAndInstall: 0,
    });
    await clickTray(app, 'update');
    await expect.poll(async () => (await updates(app)).calls.quitAndInstall).toBe(1);
    const log = fs.readFileSync(path.join((await runnerState(app)).logs, 'runner.log'), 'utf8');
    expect(log).toContain('"event":"update installing"');
    expect(log).not.toContain('/api/v1/desktop/releases');
  });

  test('Restart to Update during a coding job waits for the job, takes no new one, then restarts', async () => {
    test.setTimeout(JOB_TEST_MS);
    repo = gitRepo();
    server.publishRelease({ currentRelease: NEXT });
    const job = server.queueJob(contractJob({ jobId: 'job_e2e_update_wait', prompt: `update-wait-${Date.now()}`, preferences: SAVED_FOR_CHAT }, SETTINGS));
    launched = await launchApp({ startUrl: `${server.url}/`, env: { ...FAKE_UPDATER, FAKE_CLI_FIXTURE: fixturePath('claude-code', 'stopped'), GENFLOWLY_TEST_FOLDER: repo } });
    const { app } = launched;
    await expect.poll(() => job.events.map((e) => `${e.type}:${e.status}`), { timeout: await sinceClaim(job) }).toEqual(['command:started']);
    await expect.poll(() => updateKind(app), { timeout: 15_000 }).toBe('available');
    await clickMenuItem(app, 'update');
    await expect.poll(() => updateKind(app)).toBe('ready');
    await clickMenuItem(app, 'update');
    await expect.poll(async () => (await updates(app)).state).toMatchObject({ kind: 'ready', afterJob: true, onQuit: false });
    expect((await trayMenu(app)).items.find((item) => item.id === 'update-state')?.label).toBe(`Update ${NEXT} ready: restarts when the coding job ends`);
    const next = server.queueJob(contractJob({ jobId: 'job_e2e_update_next', preferences: SAVED_FOR_CHAT }, SETTINGS));
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect((await updates(app)).calls.quitAndInstall).toBe(0);
    expect(job.status).toBe('running');

    server.stopJob(job.job.jobId);
    await expect.poll(async () => (await updates(app)).calls.quitAndInstall, { timeout: 15_000 }).toBe(1);
    expect(next.status).toBe('queued');
  });
});
