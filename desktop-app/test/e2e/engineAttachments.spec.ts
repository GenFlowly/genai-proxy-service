import { expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { FakeOpenAi } from '../fake-vendor/openai';
import { closeApp, launchApp, LaunchedApp, LIVE, realEngineEnv, screenshotOnFailure } from './app';
import { hasWebBuild, identityOf, pageReady, UNREACHABLE_API, WEB_BUILD, WEB_BUILD_HELP } from './webBuild';

/*
 * Attachments as This Mac (UA-622), CI mode: the real Mac web build from the app scheme, the real
 * sidecar, a fake OpenAI behind the gateway. The page makes the calls its attachment service
 * makes, from its own origin, under its CSP: presign, PUT to the upload URL, the view URL; a Chat
 * turn sends the image and the PDF to the vendor from the blobs folder; a reply's file opens.
 */

/** A fake key, made of repeats so no secret scanner takes it for a real one. */
const KEY = `sk-e2e-${'a'.repeat(24)}`;
/** A 1x1 PNG. */
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64');
/** The attachments bucket's host for this run, in a domain that never exists. */
const BUCKET = 'https://bucket.attachments.invalid';
const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n');

interface Probe {
  __unbiaseRunner?: { engine(): { state: { kind: string } } | null; openedAttachments(): string[] };
}

const engineState = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as Probe).__unbiaseRunner!.engine()?.state.kind);
const opened = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as Probe).__unbiaseRunner!.openedAttachments());

interface Uploaded {
  presign: { status: number; body: { attachmentId: string; s3Key: string; mediaType: string; uploadUrl: string } };
  put: number;
  view: { status: number; body: { url: string } };
  served: { status: number; type: string | null; base64: string };
}

/** The page's attachment service's calls, made from the page: presign, PUT the bytes to the upload URL, the view URL and its bytes. */
function upload(window: Page, name: string, type: string, bytes: Buffer): Promise<Uploaded> {
  return window.evaluate(async ([fileName, mediaType, base64]) => {
    const data = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const auth = { Authorization: 'Bearer host-identity.local' };
    const presigned = await fetch('/api/v1/attachments', { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ fileName, mediaType, sizeBytes: data.length }) });
    const presign = await presigned.json();
    const put = await fetch(presign.uploadUrl, { method: 'PUT', headers: { ...auth, 'Content-Type': presign.mediaType }, body: data });
    const viewed = await fetch(`/api/v1/attachments/url?attachmentId=${encodeURIComponent(presign.attachmentId)}`, { headers: auth });
    const view = await viewed.json();
    const content = await fetch(view.url);
    const back = new Uint8Array(await content.arrayBuffer());
    return {
      presign: { status: presigned.status, body: presign },
      put: put.status,
      view: { status: viewed.status, body: view },
      served: { status: content.status, type: content.headers.get('content-type'), base64: btoa(String.fromCharCode(...back)) },
    };
  }, [name, type, bytes.toString('base64')] as const);
}

test.describe('Attachments as This Mac through the engine sidecar (UA-622), CI mode', () => {
  const engine = realEngineEnv();
  test.skip(LIVE || !engine, 'CI mode with the Mac venv only');
  test.skip(!hasWebBuild(), WEB_BUILD_HELP);

  let vendor: FakeOpenAi;
  let launched: LaunchedApp | undefined;

  test.beforeEach(async () => { vendor = await new FakeOpenAi({ words: () => ['A red ', 'dot and ', 'a blank page.'] }).start(); });
  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
    await closeApp(launched?.app);
    launched = undefined;
    await vendor.stop();
  });

  test('an image and a PDF go up same-origin, reach the vendor in a Chat turn from the blobs folder, and a reply\'s file opens on the Mac', async () => {
    test.setTimeout(300_000);
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-attach-'));
    launched = await launchApp({
      userDataDir: profile,
      env: {
        ...engine!, GENFLOWLY_WEB_BUILD_DIR: WEB_BUILD, GENFLOWLY_API_ORIGIN: UNREACHABLE_API, GENFLOWLY_ATTACHMENT_UPLOAD_ORIGINS: BUCKET,
        GENFLOWLY_GATEWAY_OPENAI_URL: vendor.url, GENFLOWLY_TEST_GATEWAY_HTTP: '1', GENFLOWLY_TEST_VENDOR_KEYS: JSON.stringify({ 'llm:local/openai': KEY }),
      },
    });
    const { app, window: page } = launched;
    await expect.poll(() => engineState(app), { timeout: 120_000 }).toBe('ready');
    await pageReady(page);
    expect(await identityOf(app)).toEqual({ mode: 'local', user: { id: 'local', name: 'This Mac' } });

    const image = await upload(page, 'dot.png', 'image/png', PNG);
    expect(image.presign).toMatchObject({ status: 200, body: { mediaType: 'image/png', uploadUrl: `/api/v1/attachments/${image.presign.body.attachmentId}/content` } });
    expect(image.presign.body.s3Key).toBe(`customers/local/attachments/${image.presign.body.attachmentId}`);
    expect([image.put, image.view.status, image.served.status, image.served.type]).toEqual([200, 200, 200, 'image/png']);
    expect(Buffer.from(image.served.base64, 'base64')).toEqual(PNG);
    const pdfUpload = await upload(page, 'blank.pdf', 'application/pdf', PDF);
    expect([pdfUpload.put, pdfUpload.served.type]).toEqual([200, 'application/pdf']);
    expect(fs.readFileSync(path.join(profile, 'engine-data', 'blobs', 'customers', 'local', 'attachments', pdfUpload.presign.body.attachmentId))).toEqual(PDF);

    const turn = await page.evaluate(async (attachments) => {
      const response = await fetch('/api/v1/generate-text-stream', {
        method: 'POST',
        headers: { Authorization: 'Bearer host-identity.local', 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: { prompt: 'What is in these?', attachments }, aiConfig: { aiVendor: 'OPENAI', model: 'gpt-5.4-nano' }, conversationId: '', client: 'REACT_APP', generationId: 'gen-attach-1' }),
      });
      return { status: response.status, text: await response.text() };
    }, [image, pdfUpload].map((u, i) => ({ attachmentId: u.presign.body.attachmentId, s3Key: u.presign.body.s3Key, mediaType: u.presign.body.mediaType, filename: i ? 'blank.pdf' : 'dot.png' })));
    expect(turn.status).toBe(200);
    const frames = turn.text.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => JSON.parse(line) as { t: string; v?: string; status?: string });
    expect(frames.at(-1)).toMatchObject({ t: 'done', status: 'ok' });
    expect(frames.filter((f) => f.t === 'c').map((f) => f.v).join('')).toBe('A red dot and a blank page.');
    const [call] = vendor.calls;
    expect(call.authorization).toBe(`Bearer ${KEY}`);
    expect(call.body).toContain(`data:image/png;base64,${PNG.toString('base64')}`);
    expect(call.body).toContain(PDF.toString('base64'));

    // A reply's file opens on the Mac: the page's window.open of its view URL is the app's to answer (hidden here: written, not shown).
    await page.evaluate((url) => { window.open(url, '_blank', 'noopener,noreferrer'); }, pdfUpload.view.body.url);
    await expect.poll(() => opened(app), { timeout: 15_000 }).toHaveLength(1);
    const [file] = await opened(app);
    expect(path.extname(file)).toBe('.pdf');
    expect(fs.readFileSync(file)).toEqual(PDF);

    // The bucket's host is the one place outside the app the page's CSP lets an attachment's bytes go; anywhere else is refused before a request is made.
    const policy = await page.evaluate(async () => (await fetch(location.href)).headers.get('content-security-policy'));
    expect(policy?.split('; ').filter((directive) => directive.startsWith('connect-src'))).toEqual([`connect-src 'self' ${BUCKET}`]);
    const elsewhere = [
      'https://elsewhere.invalid', `${BUCKET}.elsewhere.invalid`, 'https://other-bucket.attachments.invalid', 'https://attachments.invalid', `${BUCKET}:8443`, BUCKET.replace('https:', 'http:'),
    ].map((origin) => `${origin}/customers/x/attachments/y`);
    const sent = await page.evaluate(async (urls) => {
      const refused: { url: string; directive: string }[] = [];
      document.addEventListener('securitypolicyviolation', (event) => refused.push({ url: event.blockedURI, directive: event.effectiveDirective }));
      const outcomes = await Promise.all(urls.map((url) => fetch(url, { method: 'PUT', body: 'x' }).then(() => 'sent', () => 'refused')));
      await new Promise((resolve) => setTimeout(resolve, 100));
      return { outcomes, refused };
    }, elsewhere);
    expect(sent.outcomes).toEqual(elsewhere.map(() => 'refused'));
    expect(sent.refused.map(({ directive }) => directive)).toEqual(elsewhere.map(() => 'connect-src'));
    expect(sent.refused.map(({ url }) => url).sort()).toEqual([...elsewhere].sort());
    fs.rmSync(profile, { recursive: true, force: true });
  });
});
