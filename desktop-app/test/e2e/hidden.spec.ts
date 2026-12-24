import { expect, test } from '@playwright/test';
import fs from 'fs';
import { FakeServer } from '../fake-server/fakeServer';
import { closeApp, launchApp, LaunchedApp, LIVE, screenshot, windowPresence } from './app';

/** PNG files start with these eight bytes. */
const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

test.describe('hidden test mode (UA-466), CI mode', () => {
  test.skip(LIVE, 'CI mode only');
  test.skip(process.env.GENFLOWLY_VISIBLE === '1', 'the person asked to watch this run');

  let server: FakeServer;
  let launched: LaunchedApp | undefined;

  test.beforeEach(async () => {
    server = await new FakeServer().start();
  });

  test.afterEach(async () => {
    await closeApp(launched?.app);
    launched = undefined;
    await server.stop();
  });

  test('runs with nothing on screen: the window is hidden, the Dock icon too, and there is no menu bar item', async () => {
    launched = await launchApp({ startUrl: `${server.url}/` });
    const { app, window } = launched;
    await expect(window).toHaveTitle('Stub');
    expect(await windowPresence(app)).toEqual({ hidden: true, visible: false });
    const shell = await app.evaluate(({ app: electronApp, BrowserWindow }) => ({
      windows: BrowserWindow.getAllWindows().map((w) => ({ visible: w.isVisible(), focused: w.isFocused() })),
      dock: electronApp.dock?.isVisible() ?? false,
    }));
    expect(shell).toEqual({ windows: [{ visible: false, focused: false }], dock: false });
    // The page runs all the same: its call to our API went through.
    await expect(window.locator('#status')).toHaveText('pinged 200');
    // At the window's own width whatever the display: CI's 1024x768 one gave the page 1024, its narrow layout (UA-602).
    const workArea = await app.evaluate(({ screen }) => screen.getPrimaryDisplay().workAreaSize);
    expect(await window.evaluate(() => globalThis.innerWidth), `the display's work area is ${workArea.width}x${workArea.height}`).toBe(1280);
  });

  test('still paints its page, so a screenshot of the hidden window lands as a PNG', async ({}, testInfo) => {
    launched = await launchApp({ startUrl: `${server.url}/` });
    const { app, window } = launched;
    await expect(window.locator('#status')).toHaveText('pinged 200');
    const file = testInfo.outputPath('hidden.png');
    const taken = await screenshot(app, file);
    expect(taken.visible).toBe(false);
    if (taken.captured) {
      expect(taken.width).toBeGreaterThan(0);
      expect(taken.height).toBeGreaterThan(0);
      const bytes = fs.readFileSync(file);
      expect(bytes.subarray(0, 8).equals(PNG_HEADER)).toBe(true);
      expect(bytes.length).toBeGreaterThan(1000);
    } else {
      // CI's Intel runners give a hidden window no compositor (UnknownVizError); the page still ran.
      testInfo.annotations.push({ type: 'note', description: 'no capture of a hidden window on this machine' });
    }
    // The window stayed hidden through the capture.
    expect(await windowPresence(app)).toEqual({ hidden: true, visible: false });
  });
});
