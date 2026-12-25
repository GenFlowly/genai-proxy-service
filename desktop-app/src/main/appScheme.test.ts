import fs from 'fs';
import os from 'os';
import path from 'path';
import { CONTENT_SECURITY_POLICY, contentSecurityPolicy, contentTypeFor, createAppSchemeHandler, DEFAULT_ATTACHMENT_ORIGINS, parseAttachmentOrigins, registerAppScheme, resolveWebFile } from './appScheme';
import { APP_SCHEME, APP_START_URL } from './config';

const ORIGIN = APP_START_URL.replace(/\/$/, '');

function webBuild(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'web-build-'));
  fs.mkdirSync(path.join(dir, 'static', 'js'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>App</title>');
  fs.writeFileSync(path.join(dir, 'static', 'js', 'main.0123abcd.js'), 'console.log(1)');
  fs.writeFileSync(path.join(dir, 'logo.svg'), '<svg/>');
  fs.writeFileSync(path.join(dir, 'font.woff2'), 'woff');
  fs.writeFileSync(path.join(dir, 'manifest.json'), '{}');
  fs.writeFileSync(path.join(dir, '..', `${path.basename(dir)}-secret.txt`), 'outside');
  return dir;
}

describe('the app scheme', () => {
  let dir: string;
  const api = jest.fn(async (request: Request) => new Response(`api ${new URL(request.url).pathname}`, { status: 299 }));
  const handler = () => createAppSchemeHandler({ webBuildDir: dir, api });

  beforeAll(() => {
    dir = webBuild();
  });
  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(`${dir}-secret.txt`, { force: true });
  });
  beforeEach(() => api.mockClear());

  it('is registered as standard, secure, with fetch, CORS and streaming, before the app is ready', () => {
    const protocol = { registerSchemesAsPrivileged: jest.fn() };
    registerAppScheme(protocol);
    expect(protocol.registerSchemesAsPrivileged).toHaveBeenCalledWith([{
      scheme: APP_SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
    }]);
  });

  it.each(['/', '/build', '/build/abc-123', '/settings/mac-app', '/chat/x/z'])('serves index.html for the page %s, uncached and under the policy', async (pathname) => {
    const response = await handler()(new Request(`${ORIGIN}${pathname}`));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('<title>App</title>');
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-security-policy')).toBe(CONTENT_SECURITY_POLICY);
  });

  it.each([
    ['/static/js/main.0123abcd.js', 'text/javascript; charset=utf-8', 'public, max-age=31536000, immutable'],
    ['/logo.svg', 'image/svg+xml', 'no-cache'],
    ['/font.woff2', 'font/woff2', 'no-cache'],
    ['/manifest.json', 'application/json; charset=utf-8', 'no-cache'],
  ])('serves %s as %s, cached: %s, with no policy', async (pathname, type, cache) => {
    const response = await handler()(new Request(`${ORIGIN}${pathname}`));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(type);
    expect(response.headers.get('cache-control')).toBe(cache);
    expect(response.headers.get('content-security-policy')).toBeNull();
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('knows the content types of a web build', () => {
    expect(contentTypeFor('a.css')).toBe('text/css; charset=utf-8');
    expect(contentTypeFor('a.PNG')).toBe('image/png');
    expect(contentTypeFor('a.wasm')).toBe('application/wasm');
    expect(contentTypeFor('a.unknown')).toBe('application/octet-stream');
  });

  it('answers 404 for a file that is not there, and for a path that leaves the build folder', async () => {
    expect((await handler()(new Request(`${ORIGIN}/missing.js`))).status).toBe(404);
    const outside = `${path.basename(dir)}-secret.txt`;
    for (const pathname of [`/../${outside}`, `/%2e%2e/${outside}`, `/static/..%2f..%2f${outside}`, `/..%5c${outside}`]) {
      const response = await handler()(new Request(`${ORIGIN}${pathname}`));
      expect(response.status).toBe(404);
      expect(await response.text()).not.toContain('outside');
    }
    expect(resolveWebFile(dir, `/../${outside}`)).toBe(path.join(dir, outside));
    expect(resolveWebFile(dir, '/a/../../..//etc/passwd.txt')).toBe(path.join(dir, 'etc', 'passwd.txt'));
    expect(resolveWebFile(dir, '/%E0%A4%A')).toBeNull();
    expect(resolveWebFile(dir, '/static/js/main.0123abcd.js')).toBe(path.join(dir, 'static', 'js', 'main.0123abcd.js'));
  });

  it('answers 404 for another host on the scheme', async () => {
    expect((await handler()(new Request(`${APP_SCHEME}://other/index.html`))).status).toBe(404);
  });

  it('hands /api and everything under it to the facade, whatever the method', async () => {
    const response = await handler()(new Request(`${ORIGIN}/api/v1/conversations?space=build`, { method: 'POST', body: '{}' }));
    expect(response.status).toBe(299);
    expect(await response.text()).toBe('api /api/v1/conversations');
    expect((await handler()(new Request(`${ORIGIN}/api`))).status).toBe(299);
    expect((await handler()(new Request(`${ORIGIN}/apix`))).status).toBe(200);
    expect(api).toHaveBeenCalledTimes(2);
  });

  it('refuses to change files, and answers a HEAD without a body', async () => {
    expect((await handler()(new Request(`${ORIGIN}/logo.svg`, { method: 'DELETE' }))).status).toBe(405);
    const head = await handler()(new Request(`${ORIGIN}/logo.svg`, { method: 'HEAD' }));
    expect(head.status).toBe(200);
    expect(head.headers.get('content-length')).toBe('6');
    expect(await head.text()).toBe('');
  });

  it('says so when the app carries no web build', async () => {
    const response = await createAppSchemeHandler({ webBuildDir: null, api })(new Request(`${ORIGIN}/build`));
    expect(response.status).toBe(404);
    expect(await response.text()).toMatch(/no web build/);
  });

  it('lets scripts and API calls come only from the scheme, attachment bytes also go to the attachments bucket, images also from data URLs and https', () => {
    const directives = Object.fromEntries(CONTENT_SECURITY_POLICY.split('; ').map((d) => [d.split(' ')[0], d.split(' ').slice(1)]));
    expect(directives['default-src']).toEqual(["'none'"]);
    expect(directives['script-src']).toEqual(["'self'"]);
    expect(directives['connect-src']).toEqual(["'self'", 'https://*.s3.amazonaws.com']);
    expect(directives['img-src']).toEqual(expect.arrayContaining(["'self'", 'data:']));
    expect(directives['font-src']).toEqual(["'self'", 'data:']);
    expect(directives['frame-ancestors']).toEqual(["'none'"]);
    expect(CONTENT_SECURITY_POLICY).not.toMatch(/unsafe-eval|[ :]\*(;|$| )/);
  });

  it("a deployment's attachments host takes the default's place in connect-src, and the HTML says it", async () => {
    expect(contentSecurityPolicy(['https://prod-attachments.s3.us-west-2.amazonaws.com'])).toContain("connect-src 'self' https://prod-attachments.s3.us-west-2.amazonaws.com;");
    expect(contentSecurityPolicy([])).toContain("connect-src 'self';");
    expect(DEFAULT_ATTACHMENT_ORIGINS).toEqual(['https://*.s3.amazonaws.com']);
    const handler = createAppSchemeHandler({ webBuildDir: dir, api, attachmentOrigins: ['https://bucket.s3.amazonaws.com'], readFile: async () => Buffer.from('<html></html>') });
    const response = await handler(new Request(`${ORIGIN}/`));
    expect(response.headers.get('content-security-policy')).toContain("connect-src 'self' https://bucket.s3.amazonaws.com;");
  });

  it('reads attachment origins as https hosts only, and refuses anything wider', () => {
    expect(parseAttachmentOrigins('https://A.s3.amazonaws.com, https://*.s3.us-west-2.amazonaws.com')).toEqual(['https://a.s3.amazonaws.com', 'https://*.s3.us-west-2.amazonaws.com']);
    expect(parseAttachmentOrigins(['https://b.s3.amazonaws.com'])).toEqual(['https://b.s3.amazonaws.com']);
    expect(parseAttachmentOrigins('')).toEqual([]);
    expect(parseAttachmentOrigins(undefined)).toBeNull();
    for (const bad of ['*', 'https://*', 'https:', 'http://b.s3.amazonaws.com', 'https://b.s3.amazonaws.com/path', 'https://b.s3.amazonaws.com:443', 'b.s3.amazonaws.com', "https://x.com 'unsafe-inline'", 'https://x.com;script-src *', 'data:']) {
      expect(parseAttachmentOrigins(bad)).toBeNull();
    }
    expect(parseAttachmentOrigins([1])).toBeNull();
  });
});
