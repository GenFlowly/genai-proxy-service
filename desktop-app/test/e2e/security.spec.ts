import { expect, test } from '@playwright/test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { APP_SCHEME_ORIGIN } from '../../src/main/config';
import { CLEAN_SHELL_ENV } from '../cleanShell';
import { FakeServer } from '../fake-server/fakeServer';
import { vendorGuard, VendorGuard } from '../security/vendorGuard';
import { closeApp, FAKE_CLAUDE_CODE_ENV, launchApp, LaunchedApp, LIVE, screenshot, screenshotOnFailure, windowPresence } from './app';

/*
 * Security probes that need the real window (UA-465): the bundled page's policy in Chromium, a page
 * on another origin against the app scheme, and the runner's own calls reaching the server by
 * plain HTTP. The app runs hidden, as every test does; the second window is never shown either.
 */

const SCREENSHOTS = '/Users/nk/workplace/offline-screenshots';

/** A web build of one probe page: its own script from the scheme, an inline script, a third-party script, and a fetch of the API origin. */
function probeBuild(apiOrigin: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'probe-web-'));
  fs.mkdirSync(path.join(dir, 'static', 'js'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), `<!doctype html><html><head><meta charset="utf-8"><title>Loading</title></head><body>
<p id="local">-</p><p id="cross">-</p><p id="violations">0</p>
<script>window.__inline = 1;</script>
<script src="${apiOrigin}/evil.js"></script>
<script src="/static/js/probe.js"></script>
</body></html>`);
  fs.writeFileSync(path.join(dir, 'static', 'js', 'probe.js'), `
const violations = [];
document.addEventListener('securitypolicyviolation', (e) => { violations.push(e.violatedDirective + ' ' + e.blockedURI); document.getElementById('violations').textContent = String(violations.length); });
window.__violations = violations;
(async () => {
  try {
    const local = await fetch('/api/v1/profile', { headers: { Authorization: 'Bearer host-identity' } });
    document.getElementById('local').textContent = String(local.status);
  } catch (e) { document.getElementById('local').textContent = 'failed ' + e.message; }
  try {
    const cross = await fetch(${JSON.stringify(apiOrigin)} + '/api/ping');
    document.getElementById('cross').textContent = 'answered ' + cross.status;
  } catch (e) { document.getElementById('cross').textContent = 'blocked'; }
  document.title = 'Probe';
})();
`);
  fs.writeFileSync(path.join(dir, 'logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  fs.writeFileSync(path.join(dir, 'static', 'js', 'marker.js'), 'window.__appScript = 1;');
  return dir;
}

/** The page another origin serves: it tries the app scheme every way a page can, then reports what it got. */
function crossOriginPage(): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Elsewhere</title></head><body>
<script>
const report = { fetch: null, image: null, script: null };
const done = () => fetch('/report', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(report) });
const image = new Image();
image.onload = () => { report.image = 'loaded'; };
image.onerror = () => { report.image = 'error'; };
image.src = '${APP_SCHEME_ORIGIN}/logo.svg';
const script = document.createElement('script');
script.onload = () => { report.script = window.__appScript ? 'ran' : 'loaded'; };
script.onerror = () => { report.script = 'error'; };
script.src = '${APP_SCHEME_ORIGIN}/static/js/marker.js';
document.body.appendChild(script);
(async () => {
  try {
    const r = await fetch('${APP_SCHEME_ORIGIN}/api/v1/profile');
    report.fetch = 'answered ' + r.status + ' ' + (await r.text()).slice(0, 40);
  } catch (e) { report.fetch = 'failed'; }
  await new Promise((resolve) => setTimeout(resolve, 1500));
  report.image = report.image ?? 'pending';
  report.script = report.script ?? 'pending';
  await done();
  document.title = 'Reported';
})();
</script></body></html>`;
}

test.describe('security probes (UA-465), CI mode', () => {
  test.skip(LIVE, 'CI mode only');

  let server: FakeServer;
  let launched: LaunchedApp | undefined;
  let build: string;
  let guard: VendorGuard;

  test.beforeEach(async () => {
    guard = vendorGuard();
    server = await new FakeServer().start();
    server.route('GET /xorigin', () => ({ html: crossOriginPage() }));
    server.route('POST /report', () => ({ json: { ok: true } }));
    build = probeBuild(server.url);
  });

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
    await closeApp(launched?.app);
    launched = undefined;
    await server.stop();
    fs.rmSync(build, { recursive: true, force: true });
    expect(guard.changed()).toEqual([]);
  });

  test('the bundled page runs its own scripts alone, calls the API through the scheme alone, and nothing of it is on screen', async () => {
    launched = await launchApp({ env: { GENFLOWLY_WEB_BUILD_DIR: build, GENFLOWLY_API_ORIGIN: server.url, GENFLOWLY_TEST_UPDATE_DELAY_MS: '500', ...FAKE_CLAUDE_CODE_ENV, ...CLEAN_SHELL_ENV } });
    const { app, window } = launched;
    await expect(window).toHaveTitle('Probe');
    expect(window.url()).toBe(`${APP_SCHEME_ORIGIN}/`);
    // The page's own call went through the facade: This Mac's profile, answered locally.
    await expect(window.locator('#local')).toHaveText('200');
    // The fetch of the API origin was refused by connect-src 'self' before any request left.
    await expect(window.locator('#cross')).toHaveText('blocked');
    expect(server.requestsTo('/api/ping')).toEqual([]);
    const page = await window.evaluate(() => {
      const w = window as unknown as { __inline?: number; __third?: number; __violations?: string[] };
      return { inline: w.__inline, third: w.__third, violations: w.__violations ?? [] };
    });
    expect(page.inline).toBeUndefined();
    expect(page.third).toBeUndefined();
    expect(server.requestsTo('/evil.js')).toEqual([]);
    // The two script refusals happen before probe.js can listen for them; the connect-src one it hears.
    expect(page.violations.some((v) => v.startsWith('connect-src'))).toBe(true);
    // The app's own reads reach the server by HTTP, untouched by the scheme: the update feed, with no token, as the updater sends it.
    await expect.poll(() => server.requestsTo('/api/v1/desktop/releases').length, { timeout: 15_000 }).toBeGreaterThan(0);
    const feed = server.requestsTo('/api/v1/desktop/releases')[0];
    expect(feed.headers.authorization).toBeUndefined();
    expect(feed.headers.host).toBe(new URL(server.url).host);
    expect(await windowPresence(app)).toEqual({ hidden: true, visible: false });
    fs.mkdirSync(SCREENSHOTS, { recursive: true });
    await screenshot(app, path.join(SCREENSHOTS, '30-security-probe-page.png'));
  });

  test('a page on another origin gets nothing from the app scheme, by fetch, image or script, and its own requests reach its server untouched', async () => {
    launched = await launchApp({ env: { GENFLOWLY_WEB_BUILD_DIR: build, GENFLOWLY_API_ORIGIN: server.url, ...FAKE_CLAUDE_CODE_ENV, ...CLEAN_SHELL_ENV } });
    const { app, window } = launched;
    await expect(window).toHaveTitle('Probe');
    const facadeCalls = async () => {
      const folder = await app.evaluate(() => (globalThis as unknown as { __unbiaseRunner: { logs: string } }).__unbiaseRunner.logs);
      const log = fs.readFileSync(path.join(folder, 'runner.log'), 'utf8');
      return log.split('\n').filter((line) => line.includes('"event":"facade"') && line.includes('"/v1/profile"')).length;
    };
    await expect.poll(facadeCalls).toBe(1);

    // A second window, hidden too, on the fake server's origin: the stand-in for any page that isn't ours.
    await app.evaluate(({ BrowserWindow }, url) => {
      const elsewhere = new BrowserWindow({ show: false, skipTaskbar: true, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } });
      void elsewhere.loadURL(url);
    }, `${server.url}/xorigin`);
    await expect.poll(() => server.requestsTo('/report').length, { timeout: 15_000 }).toBe(1);
    const report = JSON.parse(server.requestsTo('/report')[0].body) as { fetch: string; image: string; script: string };
    expect(report.fetch).toBe('failed');
    expect(report.image).toBe('error');
    expect(report.script).not.toBe('ran');
    // The facade answered the other origin nothing: the one call in the log is still the bundled page's own.
    expect(await facadeCalls()).toBe(1);
    const own = server.requestsTo('/xorigin')[0];
    expect(own.headers.authorization).toBeUndefined();
    expect(own.headers.host).toBe(new URL(server.url).host);
    expect(Object.keys(own.headers).some((h) => h.startsWith('x-unbiase') || h.startsWith('x-host'))).toBe(false);
    const windows = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.isVisible()));
    expect(windows).toEqual([false, false]);
    const log = fs.readFileSync(path.join(await app.evaluate(() => (globalThis as unknown as { __unbiaseRunner: { logs: string } }).__unbiaseRunner.logs), 'runner.log'), 'utf8');
    const refused = log.split('\n').filter((line) => line.includes('"event":"app scheme request refused"'));
    expect(refused.length).toBeGreaterThanOrEqual(3);
    expect(refused.join('\n')).not.toContain(server.url);
  });

  /**
   * The real Mac web build, when one is at hand (E2E_WEB_BUILD=<genai-react-app>/build-mac): the
   * guard refuses nothing of the real page's own, and its calls reach the facade.
   */
  test('the real web build works under the guard: its page loads, its API calls are answered, nothing of its own is refused', async () => {
    const real = process.env.E2E_WEB_BUILD;
    test.skip(!real || !fs.existsSync(path.join(real, 'index.html')), 'E2E_WEB_BUILD names no web build');
    launched = await launchApp({ env: { GENFLOWLY_WEB_BUILD_DIR: real!, GENFLOWLY_API_ORIGIN: server.url, ...FAKE_CLAUDE_CODE_ENV, ...CLEAN_SHELL_ENV } });
    const { app, window } = launched;
    await expect.poll(() => window.evaluate(() => document.querySelector('#root')?.childElementCount ?? 0), { timeout: 30_000 }).toBeGreaterThan(0);
    const reply = await window.evaluate(async () => {
      const r = await fetch('/api/v1/profile', { headers: { Authorization: 'Bearer host-identity' } });
      return { status: r.status, body: await r.text(), worker: navigator.serviceWorker?.controller?.state ?? 'none' };
    });
    expect(reply.status).toBe(200);
    expect(reply.body).toContain('This Mac');
    test.info().annotations.push({ type: 'service worker', description: reply.worker });
    const folder = await app.evaluate(() => (globalThis as unknown as { __unbiaseRunner: { logs: string } }).__unbiaseRunner.logs);
    const log = fs.readFileSync(path.join(folder, 'runner.log'), 'utf8');
    expect(log).not.toContain('"event":"app scheme request refused"');
    expect(log.split('\n').filter((line) => line.includes('"event":"facade"')).length).toBeGreaterThan(1);
    fs.mkdirSync(SCREENSHOTS, { recursive: true });
    await screenshot(app, path.join(SCREENSHOTS, '30-security-real-build.png'));
  });
});
