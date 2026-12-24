import { expect, test } from '@playwright/test';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { closeApp, launchApp, LaunchedApp, LIVE, screenshot, screenshotOnFailure, screenshotsDir } from './app';
import { hasWebBuild, pageReady, UNREACHABLE_API, WEB_BUILD, WEB_BUILD_HELP } from './webBuild';

/*
 * No internet (UA-625), CI mode: the real Mac web build, hidden, with the connectivity probe
 * pointed at a server of the test's own (GENFLOWLY_CONNECTIVITY_PROBE_URL). Blocking that server is
 * the internet going: one toast and the app desaturated within 5 s; letting it answer again is the
 * internet back: colour within 5 s and no toast. The Mac's own network is never touched. A Mac
 * that reaches everything asks the feed once a minute (a pulled network is seen at once through
 * the OS's flag); here it asks every second (GENFLOWLY_CONNECTIVITY_ONLINE_MS), so a blocked
 * target stands in for a pulled network.
 */

const MAC_TOAST = 'No internet. Replies need your model provider; search, memory and notes still work here.';
const WITHIN_MS = 5000;

/** A probe target that answers anything, and can be closed and opened again on the same port. */
class ProbeTarget {
  private server: http.Server | null = null;
  port = 0;
  hits = 0;

  async open(): Promise<void> {
    this.server = http.createServer((_req, res) => {
      this.hits += 1;
      res.writeHead(204).end();
    });
    await new Promise<void>((resolve) => this.server!.listen(this.port, '127.0.0.1', resolve));
    this.port = (this.server.address() as AddressInfo).port;
  }

  async block(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}/api/v1/desktop/releases`;
  }
}

test.describe('No internet (UA-625), CI mode', () => {
  test.describe.configure({ mode: 'serial' });
  test.skip(LIVE, 'CI mode only');
  test.skip(!hasWebBuild(), WEB_BUILD_HELP);

  let profile: string;
  let launched: LaunchedApp | undefined;
  const target = new ProbeTarget();

  test.beforeAll(async () => {
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-connectivity-'));
    await target.open();
  });

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
  });

  test.afterAll(async () => {
    await closeApp(launched?.app);
    launched = undefined;
    await target.block();
    fs.rmSync(profile, { recursive: true, force: true });
  });

  const offlineAttribute = () => launched!.window.evaluate(() => document.documentElement.dataset.connectivity ?? null);
  const veilFilter = () => launched!.window.evaluate(() => getComputedStyle(document.body, '::after').backdropFilter);

  test('online, the app is in colour and says nothing', async () => {
    launched = await launchApp({ userDataDir: profile, env: { GENFLOWLY_WEB_BUILD_DIR: WEB_BUILD, GENFLOWLY_API_ORIGIN: UNREACHABLE_API, GENFLOWLY_CONNECTIVITY_PROBE_URL: target.url, GENFLOWLY_CONNECTIVITY_ONLINE_MS: '1000' } });
    await pageReady(launched.window);
    await expect.poll(() => target.hits, { timeout: WITHIN_MS }).toBeGreaterThan(0);
    expect(await launched.window.evaluate(() => (window as unknown as { unbiaseCode: { connectivity(): Promise<unknown> } }).unbiaseCode.connectivity())).toEqual({ internet: true, cloud: true });
    expect(await offlineAttribute()).toBeNull();
    await expect(launched.window.getByText(MAC_TOAST)).toHaveCount(0);
    await screenshot(launched.app, path.join(screenshotsDir(test.info()), '50-connectivity-online.png'));
  });

  test('the probe target blocked: one toast and the app desaturated within 5 s; the toast keeps its colour', async () => {
    const started = Date.now();
    await target.block();
    await expect.poll(offlineAttribute, { timeout: WITHIN_MS }).toBe('offline');
    await expect(launched!.window.getByText(MAC_TOAST)).toHaveCount(1, { timeout: WITHIN_MS - (Date.now() - started) });
    const tookMs = Date.now() - started;
    expect(tookMs).toBeLessThan(WITHIN_MS);
    expect(await veilFilter()).toBe('grayscale(1)');
    // The toast sits above the veil, so it stays in colour.
    const toastOverVeil = await launched!.window.evaluate((text) => {
      const node = Array.from(document.querySelectorAll('*')).find((el) => el.textContent === text && el.children.length === 0);
      let el: Element | null = node ?? null;
      while (el && getComputedStyle(el).zIndex === 'auto') el = el.parentElement;
      return el ? Number(getComputedStyle(el).zIndex) : null;
    }, MAC_TOAST);
    expect(toastOverVeil).toBeGreaterThan(9000);
    // The toast's slide-in is done before the capture.
    await new Promise((resolve) => setTimeout(resolve, 500));
    await screenshot(launched!.app, path.join(screenshotsDir(test.info()), '51-connectivity-offline.png'));
    // Still one toast after a few more probes.
    await new Promise((resolve) => setTimeout(resolve, 3500));
    await expect(launched!.window.getByText(MAC_TOAST)).toHaveCount(1);
    test.info().annotations.push({ type: 'offline', description: `${tookMs} ms from blocking the probe target to the toast and grey` });
  });

  test('the probe target answering again: colour back within 5 s, and no toast', async () => {
    const started = Date.now();
    await target.open();
    await expect.poll(offlineAttribute, { timeout: WITHIN_MS }).toBeNull();
    const tookMs = Date.now() - started;
    expect(tookMs).toBeLessThan(WITHIN_MS);
    await expect(launched!.window.getByText(MAC_TOAST)).toHaveCount(0);
    expect(await veilFilter()).toBe('none');
    await screenshot(launched!.app, path.join(screenshotsDir(test.info()), '52-connectivity-back.png'));
    test.info().annotations.push({ type: 'online', description: `${tookMs} ms from unblocking to colour` });
  });
});
