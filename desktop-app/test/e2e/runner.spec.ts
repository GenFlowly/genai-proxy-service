import { expect, test } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { FakeServer, STUB_TOKEN } from '../fake-server/fakeServer';
import { filesContaining, launchApp, LaunchedApp, LIVE, runnerState, screenshotOnFailure } from './app';

test.describe('The runner, CI mode', () => {
  test.skip(LIVE, 'CI mode only');

  let server: FakeServer;
  let launched: LaunchedApp | undefined;

  test.beforeEach(async () => {
    server = await new FakeServer().start();
  });

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
    await launched?.app.close();
    launched = undefined;
    await server.stop();
  });

  test("the page's call signs it in: connected within 5 s, then a heartbeat every 15 s", async () => {
    test.setTimeout(60_000);
    const started = Date.now();
    launched = await launchApp({ startUrl: `${server.url}/` });
    await expect.poll(async () => (await runnerState(launched!.app)).kind, { timeout: 5_000 }).toBe('connected');
    expect((await runnerState(launched.app)).label).toBe('Connected: ready for coding steps');
    const { registrations } = server.runnerCalls();
    expect(registrations).toHaveLength(1);
    const body = JSON.parse(registrations[0].body);
    expect(body).toMatchObject({ appVersion: '0.1.0' });
    // Every adapter the app has, each with what it found; in CI mode only Claude Code is installed.
    expect(body.adapters).toHaveLength(3);
    expect(body.adapters).toEqual(expect.arrayContaining([
      { id: 'claude-code', installed: true, version: '2.1.309', signedIn: true },
      { id: 'codex', installed: false },
      { id: 'opencode', installed: false },
    ]));
    expect(body.runnerId).toMatch(/^[0-9a-f-]{36}$/);
    expect(registrations[0].headers.authorization).toBe(`Bearer ${STUB_TOKEN}`);
    await expect.poll(() => server.runnerCalls().heartbeats.length, { timeout: 35_000 - (Date.now() - started), intervals: [1_000] })
      .toBeGreaterThanOrEqual(2);
    expect(server.runnerCalls().heartbeats.every((r) => r.params.runnerId === body.runnerId)).toBe(true);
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

  test('signing out through Auth0 signs the runner out too', async () => {
    launched = await launchApp({ startUrl: `${server.url}/` });
    await expect.poll(async () => (await runnerState(launched!.app)).kind).toBe('connected');
    await launched.window.evaluate(() => {
      window.location.href = '/v2/logout?returnTo=%2F';
    });
    await expect.poll(async () => (await runnerState(launched!.app)).kind).toBe('signed-out');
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
