import { ElectronApplication, expect, test } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { version as VERSION } from '../../package.json';
import { parseMarker } from '../../src/main/userAgent';
import { FakeServer, STUB_TOKEN } from '../fake-server/fakeServer';
import { closeApp, filesContaining, launchApp, LaunchedApp, LIVE, runnerState, screenshotOnFailure } from './app';

/** The heartbeat a packaged app keeps (UA-120). Written out, not imported, so a changed interval fails here. */
const HEARTBEAT_MS = 15_000;
/**
 * The runner waits 15 s from the reply to its last call, and the fake server records each call
 * before replying, so a heartbeat is never early: this only covers millisecond rounding.
 */
const CLOCK_ROUNDING_MS = 100;
/** Room for the reply and the next call on a busy Mac. A 30 s heartbeat would still fail. */
const HEARTBEAT_LATE_MS = 5_000;

interface TrayProbe {
  __unbiaseRunner?: { identity(): { mode: string }; clickTray(id: string): void };
}

/** Who the app is, read in the app's main process. */
function identityMode(app: ElectronApplication): Promise<string> {
  return app.evaluate(() => (globalThis as unknown as TrayProbe).__unbiaseRunner!.identity().mode);
}

/** When the runner's log first shows this state. */
function stateLoggedAt(logs: string, state: string): number {
  const entry = fs.readFileSync(path.join(logs, 'runner.log'), 'utf8').split('\n').filter(Boolean)
    .map((line) => JSON.parse(line) as { at: string; event: string; state?: string })
    .find((line) => line.event === 'state' && line.state === state);
  if (!entry) throw new Error(`runner.log never shows "${state}"`);
  return Date.parse(entry.at);
}

test.describe('The runner, CI mode', () => {
  test.skip(LIVE, 'CI mode only');

  let server: FakeServer;
  let launched: LaunchedApp | undefined;

  test.beforeEach(async () => {
    server = await new FakeServer().start();
  });

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
    await closeApp(launched?.app);
    launched = undefined;
    await server.stop();
  });

  test("the page's call signs it in: connected within 5 s, then a heartbeat every 15 s", async () => {
    test.setTimeout(120_000);
    launched = await launchApp({ startUrl: `${server.url}/` });
    await expect.poll(async () => (await runnerState(launched!.app)).kind, { timeout: 30_000 }).toBe('connected');
    const { label, logs } = await runnerState(launched.app);
    expect(label).toBe('Connected: ready for coding steps');
    const connectedAfterMs = stateLoggedAt(logs, 'connected') - stateLoggedAt(logs, 'connecting');
    expect(connectedAfterMs, 'from signing in to connected').toBeLessThan(5_000);
    const { registrations } = server.runnerCalls();
    expect(registrations).toHaveLength(1);
    const body = JSON.parse(registrations[0].body);
    expect(body).toMatchObject({ appVersion: VERSION });
    // Every adapter the app has, each with what it found; in CI mode only Claude Code is installed.
    expect(body.adapters).toHaveLength(3);
    expect(body.adapters).toEqual(expect.arrayContaining([
      { id: 'claude-code', installed: true, version: '2.1.309', signedIn: true },
      { id: 'codex', installed: false },
      { id: 'opencode', installed: false },
    ]));
    expect(body.runnerId).toMatch(/^[0-9a-f-]{36}$/);
    expect(registrations[0].headers.authorization).toBe(`Bearer ${STUB_TOKEN}`);
    // The server reads the app's version from the runner's own calls too (P-UA-25).
    expect(parseMarker(registrations[0].headers['user-agent'])).toEqual({ version: VERSION, runnerId: body.runnerId });
    const registeredAt = registrations[0].at;
    await expect.poll(() => server.runnerCalls().heartbeats.length, {
      timeout: registeredAt + 2 * (HEARTBEAT_MS + HEARTBEAT_LATE_MS) - Date.now(),
      intervals: [1_000],
    }).toBeGreaterThanOrEqual(2);
    const { heartbeats } = server.runnerCalls();
    expect(heartbeats.every((r) => r.params.runnerId === body.runnerId)).toBe(true);
    const gaps = [heartbeats[0].at - registeredAt, heartbeats[1].at - heartbeats[0].at];
    for (const gap of gaps) {
      expect(gap, `heartbeat gaps ${gaps.join(', ')} ms`).toBeGreaterThanOrEqual(HEARTBEAT_MS - CLOCK_ROUNDING_MS);
      expect(gap, `heartbeat gaps ${gaps.join(', ')} ms`).toBeLessThan(HEARTBEAT_MS + HEARTBEAT_LATE_MS);
    }
  });

  test('stopping the server shows offline; starting it again reconnects, with no restart', async () => {
    launched = await launchApp({ startUrl: `${server.url}/`, env: { GENFLOWLY_TEST_HEARTBEAT_MS: '500' } });
    await expect.poll(async () => (await runnerState(launched!.app)).kind).toBe('connected');
    const port = server.port;
    await server.stop();
    await expect.poll(async () => (await runnerState(launched!.app)).kind, { timeout: 10_000 }).toBe('offline');
    expect((await runnerState(launched.app)).label).toBe("Offline: can't reach Unbiase AI, retrying");
    await server.start(port);
    await expect.poll(async () => (await runnerState(launched!.app)).kind, { timeout: 20_000 }).toBe('connected');
  });

  test("our API's 401 signs it out, and the heartbeats stop", async () => {
    server.route('GET /api/v1/profile', () => ({ status: 401, json: { code: 'UNAUTHORIZED' } }));
    launched = await launchApp({ startUrl: `${server.url}/`, env: { GENFLOWLY_TEST_HEARTBEAT_MS: '500' } });
    await expect.poll(async () => (await runnerState(launched!.app)).kind).toBe('connected');
    await launched.window.evaluate((token) => fetch('/api/v1/profile', { headers: { Authorization: `Bearer ${token}` } }), STUB_TOKEN);
    await expect.poll(async () => (await runnerState(launched!.app)).kind).toBe('signed-out');
    expect((await runnerState(launched.app)).label).toBe('Signed out: sign in to run coding steps');
    const beats = server.runnerCalls().heartbeats.length;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(server.runnerCalls().heartbeats.length).toBe(beats);
  });

  test("the page's Log out, through the bridge, signs the runner out too", async () => {
    launched = await launchApp({ startUrl: `${server.url}/` });
    await expect.poll(async () => (await runnerState(launched!.app)).kind).toBe('connected');
    await launched.window.evaluate(() => (window as unknown as { unbiaseCode: { signOut(): Promise<void> } }).unbiaseCode.signOut());
    await expect.poll(async () => (await runnerState(launched!.app)).kind).toBe('signed-out');
    expect(await identityMode(launched.app)).toBe('local');
  });

  test("the menu bar's Sign Out signs the runner out too", async () => {
    launched = await launchApp({ startUrl: `${server.url}/` });
    await expect.poll(async () => (await runnerState(launched!.app)).kind).toBe('connected');
    await launched.app.evaluate(() => (globalThis as unknown as TrayProbe).__unbiaseRunner!.clickTray('sign-out'));
    await expect.poll(async () => (await runnerState(launched!.app)).kind).toBe('signed-out');
    expect(await identityMode(launched.app)).toBe('local');
  });

  test('the token never reaches disk, the log included', async () => {
    launched = await launchApp({ startUrl: `${server.url}/`, env: { GENFLOWLY_TEST_HEARTBEAT_MS: '300' } });
    await expect.poll(async () => (await runnerState(launched!.app)).kind).toBe('connected');
    await expect.poll(() => server.runnerCalls().heartbeats.length).toBeGreaterThanOrEqual(3);
    const { logs } = await runnerState(launched.app);
    const userDataDir = launched.userDataDir;
    await launched.app.close();
    launched = undefined;
    const log = fs.readFileSync(path.join(logs, 'runner.log'), 'utf8');
    expect(log).toContain('"event":"connected"');
    expect(filesContaining(userDataDir, STUB_TOKEN)).toEqual([]);
  });
});
