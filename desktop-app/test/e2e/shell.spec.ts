import { expect, test } from '@playwright/test';
import { parseMarker } from '../../src/main/userAgent';
import { FakeServer, STUB_TOKEN } from '../fake-server/fakeServer';
import { closeApp, externalOpens, launchApp, LaunchedApp, LIVE, recordExternalOpens, screenshotOnFailure } from './app';

test.describe('Mac app shell, CI mode', () => {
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

  test('opens one window on the stub page', async () => {
    launched = await launchApp({ startUrl: `${server.url}/` });
    await expect(launched.window).toHaveTitle('Stub');
    expect(launched.app.windows()).toHaveLength(1);
  });

  test('gives the page no Node, no process and no bridge', async () => {
    launched = await launchApp({ startUrl: `${server.url}/` });
    const globals = await launched.window.evaluate(() => {
      const page = window as unknown as Record<string, unknown>;
      return [typeof page.require, typeof page.process, typeof page.electron, typeof page.module];
    });
    expect(globals).toEqual(['undefined', 'undefined', 'undefined', 'undefined']);
  });

  test('opens an outside link in the default browser and stays on the page', async () => {
    launched = await launchApp({ startUrl: `${server.url}/` });
    await recordExternalOpens(launched.app);
    // A blocked navigation never finishes, so Playwright's click would wait on it forever.
    await launched.window.evaluate(() => (document.getElementById('external') as HTMLAnchorElement).click());
    await expect.poll(() => externalOpens(launched!.app)).toEqual(['https://example.com/outside']);
    expect(await launched.window.evaluate(() => [location.href, document.title])).toEqual([`${server.url}/`, 'Stub']);
    expect(launched.app.windows()).toHaveLength(1);
  });

  test('follows a link on its own origin', async () => {
    launched = await launchApp({ startUrl: `${server.url}/` });
    await recordExternalOpens(launched.app);
    await launched.window.click('#inside');
    await expect(launched.window).toHaveTitle('Second');
    expect(await externalOpens(launched.app)).toEqual([]);
  });

  test('denies window.open and sends the link to the default browser', async () => {
    launched = await launchApp({ startUrl: `${server.url}/` });
    await recordExternalOpens(launched.app);
    const opened = await launched.window.evaluate(() => window.open('https://example.org/new') !== null);
    expect(opened).toBe(false);
    await expect.poll(() => externalOpens(launched!.app)).toEqual(['https://example.org/new']);
    expect(launched.app.windows()).toHaveLength(1);
  });

  test('blocks a page script that tries to leave for another site', async () => {
    launched = await launchApp({ startUrl: `${server.url}/` });
    await recordExternalOpens(launched.app);
    await launched.window.evaluate(() => {
      window.location.href = 'https://example.net/elsewhere';
    });
    await expect.poll(() => externalOpens(launched!.app)).toEqual(['https://example.net/elsewhere']);
    expect(await launched.window.evaluate(() => [location.href, document.title])).toEqual([`${server.url}/`, 'Stub']);
  });

  test("a server redirect to another site doesn't take the window there", async () => {
    server.route('GET /sign-in', () => ({ redirect: 'https://example.net/not-a-sign-in-page' }));
    launched = await launchApp({ startUrl: `${server.url}/` });
    await recordExternalOpens(launched.app);
    await launched.window.evaluate(() => {
      window.location.href = '/sign-in';
    });
    await expect.poll(() => externalOpens(launched!.app)).toEqual(['https://example.net/not-a-sign-in-page']);
    expect(await launched.window.evaluate(() => [location.href, document.title])).toEqual([`${server.url}/`, 'Stub']);
  });

  test("sends the user-agent marker with the page's API call", async () => {
    launched = await launchApp({ startUrl: `${server.url}/` });
    await expect(launched.window.locator('#status')).toHaveText('pinged 200');
    const ping = server.requestsTo('/api/ping')[0];
    expect(ping.headers.authorization).toBe(`Bearer ${STUB_TOKEN}`);
    const marker = parseMarker(ping.headers['user-agent']);
    expect(marker?.version).toBe('0.1.0');
    expect(marker?.runnerId).toMatch(/^[0-9a-f-]{36}$/);
    expect(ping.headers['user-agent']).not.toMatch(/Electron\//);
  });

  test('keeps the same runner id across launches', async () => {
    launched = await launchApp({ startUrl: `${server.url}/` });
    await expect(launched.window.locator('#status')).toHaveText('pinged 200');
    const { userDataDir } = launched;
    await launched.app.close();
    launched = await launchApp({ startUrl: `${server.url}/`, userDataDir });
    await expect(launched.window.locator('#status')).toHaveText('pinged 200');
    const [first, second] = server.requestsTo('/api/ping').map((r) => parseMarker(r.headers['user-agent'])?.runnerId);
    expect(first).toBeDefined();
    expect(second).toBe(first);
  });

  test("shows a \"Can't reach\" page with a way back when the web app is down", async () => {
    const down = await new FakeServer().start();
    const url = `${down.url}/`;
    await down.stop();
    launched = await launchApp({ startUrl: url });
    await expect(launched.window.getByText("Can't reach Unbiase Code")).toBeVisible();
    await expect(launched.window.getByRole('link', { name: 'Try again' })).toHaveAttribute('href', url);
  });
});
