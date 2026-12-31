import { expect, test } from '@playwright/test';
import { execFileSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { FakeServer } from '../fake-server/fakeServer';
import { plant, scan } from '../helpers/secretScan';
import { closeApp, launchApp, LaunchedApp, LIVE } from './app';

const PROMPT = 'Draft the layoff memo for the Lisbon office';

/** What a local Sentry ingest received: the envelopes' error events. */
function eventsOf(bodies: string[]): Record<string, unknown>[] {
  return bodies.flatMap((body) => {
    const lines = body.split('\n');
    const out: Record<string, unknown>[] = [];
    for (let i = 1; i < lines.length - 1; i++) {
      try {
        if (JSON.parse(lines[i]).type === 'event') out.push(JSON.parse(lines[i + 1]));
      } catch {
        // a payload line, not an item header
      }
    }
    return out;
  });
}

test.describe('crash reports and Export diagnostics (UA-627), CI mode, against a local ingest', () => {
  test.skip(LIVE, 'CI mode only');

  let server: FakeServer;
  let ingest: http.Server;
  let received: string[];
  let launched: LaunchedApp | undefined;
  let folder: string;

  test.beforeEach(async () => {
    server = await new FakeServer().start();
    received = [];
    ingest = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const raw = Buffer.concat(chunks);
        received.push((req.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(raw) : raw).toString('utf8'));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      });
    });
    await new Promise<void>((resolve) => ingest.listen(0, '127.0.0.1', resolve));
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-e2e-diagnostics-'));
  });

  test.afterEach(async () => {
    await closeApp(launched?.app);
    launched = undefined;
    await server.stop();
    ingest.closeAllConnections();
    await new Promise((resolve) => ingest.close(resolve));
    fs.rmSync(folder, { recursive: true, force: true });
  });

  test("the page's errors and a crashed page reach Sentry scrubbed, the switch stops them, and the export is a clean zip, from the page and from Help › Export Diagnostics…", async () => {
    const d = plant('e2e');
    const port = (ingest.address() as AddressInfo).port;
    launched = await launchApp({ startUrl: `${server.url}/`, env: { GENFLOWLY_SENTRY_DSN: `http://public@127.0.0.1:${port}/1`, GENFLOWLY_TEST_FOLDER: folder } });
    const { app, window, userDataDir } = launched;
    await expect(window).toHaveTitle('Stub');

    const envelope = [
      JSON.stringify({ event_id: 'a'.repeat(32) }),
      JSON.stringify({ type: 'event' }),
      JSON.stringify({
        event_id: 'a'.repeat(32), level: 'error', platform: 'javascript',
        user: { email: 'ana@example.com' }, request: { url: `unbiase-app://app/chat?q=${PROMPT}` }, extra: { prompt: PROMPT },
        breadcrumbs: [{ category: 'fetch', message: PROMPT, data: { url: `https://api.openai.com/v1?key=${d.key}` } }],
        exception: { values: [{ type: 'TypeError', value: `${PROMPT} ${d.token}`, stacktrace: { frames: [{ filename: 'unbiase-app://app/static/js/main.js', function: 'send', lineno: 1, vars: { key: d.key } }] } }] },
      }),
    ].join('\n');
    const send = () => window.evaluate((body) => (window as unknown as { unbiaseCode: { sendCrashReport(b: string): Promise<number> } }).unbiaseCode.sendCrashReport(body), envelope);
    const bridge = (call: string, arg?: unknown) => window.evaluate(([c, a]) => (window as unknown as { unbiaseCode: Record<string, (x?: unknown) => Promise<unknown>> }).unbiaseCode[c as string](a), [call, arg] as const);

    expect(await bridge('crashReports')).toBe(true);
    expect(await send()).toBe(1);
    await expect.poll(() => eventsOf(received).length, { timeout: 30_000 }).toBe(1);
    const [pageEvent] = eventsOf(received);
    expect(pageEvent).toMatchObject({ tags: { process: 'page', target: 'local' }, exception: { values: [{ type: 'TypeError', value: '' }] } });

    expect(await bridge('setCrashReports', false)).toBe(false);
    expect(await send()).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    expect(eventsOf(received)).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(path.join(userDataDir, 'crash-reports.json'), 'utf8'))).toEqual({ on: false });
    await bridge('setCrashReports', true);

    fs.writeFileSync(path.join(userDataDir, 'logs', 'engine.log'), [
      { event: 'engine output', stream: 'stderr', line: `ValueError: ${PROMPT}` },
      { event: 'turn failed', message: PROMPT },
      { at: new Date().toISOString(), v: 2, event: 'engine output', stream: 'stderr', line: `key ${d.key} token ${d.token} at ${os.homedir()}/Projects/acme` },
    ].map((entry) => `${JSON.stringify(entry)}\n`).join(''));
    expect(await bridge('exportDiagnostics')).toBe(true);
    const [zip] = fs.readdirSync(folder).filter((name) => name.endsWith('.zip'));
    expect(zip).toMatch(/^Unbiase Code diagnostics \d{4}-\d{2}-\d{2}\.zip$/);
    const unzipped = path.join(folder, 'unzipped');
    execFileSync('/usr/bin/ditto', ['-x', '-k', path.join(folder, zip), unzipped]);
    const files = fs.readdirSync(unzipped).map((name) => path.join(unzipped, name));
    expect(files.map((f) => path.basename(f))).toEqual(expect.arrayContaining(['about.txt', 'engine.log', 'runner.log']));
    expect(scan(d, { files })).toEqual([]);
    expect(files.filter((f) => fs.readFileSync(f, 'utf8').includes(PROMPT))).toEqual([]);
    expect(fs.readFileSync(path.join(unzipped, 'engine.log'), 'utf8').trim().split('\n')).toHaveLength(3);

    fs.rmSync(unzipped, { recursive: true, force: true });
    fs.rmSync(path.join(folder, zip));
    const helpItem = await app.evaluate(({ Menu }) => {
      const item = Menu.getApplicationMenu()?.getMenuItemById('export-diagnostics');
      if (!item) return null;
      const label = item.label;
      item.click();
      return label;
    });
    expect(helpItem).toBe('Export Diagnostics…');
    await expect.poll(() => fs.readdirSync(folder).filter((name) => name.endsWith('.zip')), { timeout: 15_000 }).toEqual([zip]);

    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((w) => !w.isDestroyed())?.webContents.forcefullyCrashRenderer());
    await expect.poll(() => eventsOf(received).map((e) => e.message), { timeout: 30_000 }).toContain('RENDERER_GONE');

    const all = received.join('\n');
    expect(scan(d, { captures: { ingest: all } })).toEqual([]);
    for (const leak of [PROMPT, 'ana@example.com', os.homedir(), userDataDir]) expect(all).not.toContain(leak);
  });
});
