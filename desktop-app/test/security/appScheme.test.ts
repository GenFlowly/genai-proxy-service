import fs from 'fs';
import os from 'os';
import path from 'path';
import { CONTENT_SECURITY_POLICY, createAppSchemeHandler, resolveWebFile } from '../../src/main/appScheme';
import { APP_SCHEME, APP_SCHEME_ORIGIN, resolveConfig } from '../../src/main/config';
import { APP_SCHEME_REQUESTS, appSchemeRequestAllowed, guardAppScheme, SchemeRequestDetails } from '../../src/main/security';

/*
 * Security probes of the app scheme (UA-465): it serves `unbiase-app://app` and nothing else, the
 * facade is reachable only as its `/api` branch, no path leaves the web build, and the page's
 * policy keeps scripts and API calls on the scheme.
 */

const MAIN_TS = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'main', 'main.ts'), 'utf8');

/** A web build with a secret file beside it and links into it that point outside. */
function webBuild(): { dir: string; secret: string; cleanup(): void } {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'scheme-probe-'));
  const dir = path.join(parent, 'web');
  fs.mkdirSync(path.join(dir, 'static', 'js'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><title>App</title>');
  fs.writeFileSync(path.join(dir, 'static', 'js', 'main.0123abcd.js'), 'console.log(1)');
  const secret = path.join(parent, 'secret.txt');
  fs.writeFileSync(secret, 'outside');
  fs.mkdirSync(path.join(parent, 'outside-dir'));
  fs.writeFileSync(path.join(parent, 'outside-dir', 'leak.txt'), 'leaked');
  fs.symlinkSync(secret, path.join(dir, 'link.txt'));
  fs.symlinkSync(path.join(parent, 'outside-dir'), path.join(dir, 'linked-dir'));
  fs.symlinkSync(path.join(dir, 'static', 'js', 'main.0123abcd.js'), path.join(dir, 'inside-link.js'));
  return { dir, secret, cleanup: () => fs.rmSync(parent, { recursive: true, force: true }) };
}

function directives(policy: string): Record<string, string[]> {
  return Object.fromEntries(policy.split(';').map((part) => part.trim().split(/\s+/)).map(([name, ...sources]) => [name, sources]));
}

describe('the app scheme is the only interception (probe 1)', () => {
  it('main.ts handles the app scheme once, intercepts no other scheme and rewrites no request', () => {
    const handles = MAIN_TS.match(/protocol\.handle\(/g) ?? [];
    expect(handles).toHaveLength(1);
    expect(MAIN_TS).toContain('protocol.handle(APP_SCHEME, createAppSchemeHandler({');
    for (const forbidden of ['interceptProtocol', 'interceptStreamProtocol', 'interceptBufferProtocol', 'registerFileProtocol', 'registerStreamProtocol', 'registerHttpProtocol', 'onBeforeRequest(', 'onHeadersReceived(']) {
      expect(MAIN_TS).not.toContain(forbidden);
    }
    // The one webRequest listener observes the page's bearer for the runner and passes the headers on as they came.
    expect(MAIN_TS.match(/webRequest\.onBeforeSendHeaders\(/g)).toHaveLength(1);
    expect(MAIN_TS).toContain('callback({ requestHeaders: details.requestHeaders });');
    // The facade is made once, as the scheme's /api branch, and nowhere else.
    expect(MAIN_TS.match(/createFacade\(/g)).toHaveLength(1);
    expect(MAIN_TS.indexOf('createFacade(')).toBeGreaterThan(MAIN_TS.indexOf('protocol.handle(APP_SCHEME'));
  });

  it('answers the app host alone: another host on the scheme, or a web URL, gets a 404 and the facade never hears of it', async () => {
    const build = webBuild();
    try {
      const api = jest.fn(async () => new Response('api'));
      const handler = createAppSchemeHandler({ webBuildDir: build.dir, api });
      for (const url of [`${APP_SCHEME}://other/api/v1/profile`, `${APP_SCHEME}://app.evil/api/v1/profile`, `${APP_SCHEME}://evil/index.html`, 'https://genflowly.com/api/v1/profile', 'http://localhost:3500/api/v1/profile']) {
        const response = await handler(new Request(url));
        expect([url, response.status]).toEqual([url, 404]);
      }
      expect(api).not.toHaveBeenCalled();
      expect((await handler(new Request(`${APP_SCHEME_ORIGIN}/api/v1/profile`))).status).toBe(200);
      expect(api).toHaveBeenCalledTimes(1);
    } finally {
      build.cleanup();
    }
  });
});

describe('no local route is reachable from another origin (probe 3)', () => {
  const origins = [APP_SCHEME_ORIGIN];
  const MAIN = 7;
  const top = (url: string) => ({ url, parent: null });
  const details = (over: Partial<SchemeRequestDetails>): SchemeRequestDetails => ({ url: `${APP_SCHEME_ORIGIN}/api/v1/profile`, resourceType: 'xhr', webContentsId: MAIN, frame: top(`${APP_SCHEME_ORIGIN}/build`), ...over });

  it("answers the main window's top frame on our origin, and its navigations", () => {
    expect(appSchemeRequestAllowed(details({}), MAIN, origins)).toBe(true);
    expect(appSchemeRequestAllowed(details({ resourceType: 'image', url: `${APP_SCHEME_ORIGIN}/logo.svg` }), MAIN, origins)).toBe(true);
    expect(appSchemeRequestAllowed(details({ resourceType: 'mainFrame', url: `${APP_SCHEME_ORIGIN}/`, frame: top('about:blank') }), MAIN, origins)).toBe(true);
    expect(appSchemeRequestAllowed(details({ resourceType: 'mainFrame', frame: null }), MAIN, origins)).toBe(true);
  });

  it('refuses another window, a frame inside the page, a page on another origin in the main window, and a window not yet there', () => {
    expect(appSchemeRequestAllowed(details({ webContentsId: MAIN + 1, frame: top('http://127.0.0.1:4321/xorigin') }), MAIN, origins)).toBe(false);
    expect(appSchemeRequestAllowed(details({ webContentsId: MAIN + 1 }), MAIN, origins)).toBe(false);
    expect(appSchemeRequestAllowed(details({ frame: { url: `${APP_SCHEME_ORIGIN}/build`, parent: {} } }), MAIN, origins)).toBe(false);
    expect(appSchemeRequestAllowed(details({ frame: top('https://auth.genflowly.com/u/login') }), MAIN, origins)).toBe(false);
    expect(appSchemeRequestAllowed(details({ frame: top('file:///Users/x/page.html') }), MAIN, origins)).toBe(false);
    expect(appSchemeRequestAllowed(details({ frame: top('data:text/html,hi') }), MAIN, origins)).toBe(false);
    expect(appSchemeRequestAllowed(details({ frame: null }), MAIN, origins)).toBe(false);
    expect(appSchemeRequestAllowed(details({}), null, origins)).toBe(false);
    expect(appSchemeRequestAllowed(details({ webContentsId: MAIN + 1, resourceType: 'mainFrame' }), MAIN, origins)).toBe(false);
  });

  it('refuses a request with no window behind it, such as a service worker\'s of another origin: the page itself never makes one', () => {
    expect(appSchemeRequestAllowed(details({ webContentsId: undefined, frame: null }), MAIN, origins)).toBe(false);
    expect(appSchemeRequestAllowed(details({ webContentsId: undefined, frame: null, resourceType: 'script', url: `${APP_SCHEME_ORIGIN}/static/js/main.js` }), null, origins)).toBe(false);
    // The scheme is registered without the service worker privilege, so no worker of the page's own ever asks it anything.
    const appScheme = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'main', 'appScheme.ts'), 'utf8');
    expect(appScheme).not.toContain('allowServiceWorkers');
  });

  it('watches the app scheme alone, cancels what it refuses, and main.ts wires it on the default session', () => {
    expect(APP_SCHEME_REQUESTS).toBe(`${APP_SCHEME}://*/*`);
    const listeners: { urls: string[]; listener: (d: SchemeRequestDetails, cb: (r: { cancel?: boolean }) => void) => void }[] = [];
    const session = { webRequest: { onBeforeRequest: (filter: { urls: string[] }, listener: (typeof listeners)[number]['listener']) => listeners.push({ urls: filter.urls, listener }) } };
    const refused: SchemeRequestDetails[] = [];
    guardAppScheme(session, () => MAIN, origins, (d) => refused.push(d));
    expect(listeners).toHaveLength(1);
    expect(listeners[0].urls).toEqual([`${APP_SCHEME}://*/*`]);
    const answers: { cancel?: boolean }[] = [];
    listeners[0].listener(details({}), (r) => answers.push(r));
    listeners[0].listener(details({ webContentsId: MAIN + 1, frame: top('http://127.0.0.1:4321/') }), (r) => answers.push(r));
    expect(answers).toEqual([{ cancel: false }, { cancel: true }]);
    expect(refused).toHaveLength(1);
    expect(MAIN_TS).toContain('guardAppScheme(session.defaultSession');
    expect(MAIN_TS).toContain("facadeLog('app scheme request refused', { resourceType: details.resourceType, webContents: details.webContentsId ?? null })");
  });
});

describe("the page's policy (probe 3)", () => {
  const policy = directives(CONTENT_SECURITY_POLICY);

  it("lets scripts come from the scheme alone: no inline, no eval, no other origin", () => {
    expect(policy['script-src']).toEqual(["'self'"]);
    expect(policy['default-src']).toEqual(["'none'"]);
    // No frame, object or child source is named, so default-src 'none' refuses them all.
    for (const name of ['object-src', 'frame-src', 'child-src', 'prefetch-src']) expect(policy[name]).toBeUndefined();
    expect(policy['frame-ancestors']).toEqual(["'none'"]);
    expect(policy['base-uri']).toEqual(["'self'"]);
    expect(policy['form-action']).toEqual(["'self'"]);
    expect(policy['worker-src']).toEqual(["'self'", 'blob:']);
  });

  it('keeps API calls on the scheme: connect-src is self and the attachments bucket alone, so a script fetching the API origin is refused', () => {
    expect(policy['connect-src']).toEqual(["'self'", 'https://*.s3.amazonaws.com']);
    expect(policy['connect-src'].some((source) => /api(-development)?\.genflowly\.com|^https:$|^\*$/.test(source))).toBe(false);
  });

  it("allows what the composer and avatars need, and no more: inline styles and https images", () => {
    expect(policy['style-src']).toEqual(["'self'", "'unsafe-inline'"]);
    expect(policy['img-src']).toEqual(["'self'", 'data:', 'blob:', 'https:']);
    expect(policy['font-src']).toEqual(["'self'", 'data:']);
    expect(CONTENT_SECURITY_POLICY).not.toMatch(/script-src[^;]*(unsafe|http|blob|data)/);
  });

  it('is on every HTML answer and on nothing else', async () => {
    const build = webBuild();
    try {
      const handler = createAppSchemeHandler({ webBuildDir: build.dir, api: async () => new Response('api') });
      for (const page of ['/', '/build', '/settings/mac-app/search', '/index.html']) {
        expect((await handler(new Request(`${APP_SCHEME_ORIGIN}${page}`))).headers.get('content-security-policy')).toBe(CONTENT_SECURITY_POLICY);
      }
      const asset = await handler(new Request(`${APP_SCHEME_ORIGIN}/static/js/main.0123abcd.js`));
      expect(asset.headers.get('content-security-policy')).toBeNull();
      expect(asset.headers.get('x-content-type-options')).toBe('nosniff');
    } finally {
      build.cleanup();
    }
  });
});

describe('path traversal on the app scheme (probe 4)', () => {
  let build: ReturnType<typeof webBuild>;
  const api = jest.fn(async () => new Response('api', { status: 299 }));
  beforeAll(() => {
    build = webBuild();
  });
  afterAll(() => build.cleanup());
  beforeEach(() => api.mockClear());

  const attempts = [
    '/../secret.txt',
    '/../../secret.txt',
    '/static/../../secret.txt',
    '/%2e%2e/secret.txt',
    '/%2E%2E/%2E%2E/secret.txt',
    '/..%2fsecret.txt',
    '/%2e%2e%2fsecret.txt',
    '/%252e%252e/secret.txt',
    '/%252e%252e%252fsecret.txt',
    '/..%5csecret.txt',
    '/..\\secret.txt',
    '/static/js/..%2f..%2f..%2fsecret.txt',
    '/%c0%ae%c0%ae/secret.txt',
    '/.%2e/secret.txt',
    '/%00/secret.txt',
    '/static%00/../../secret.txt',
  ];

  it.each(attempts)('never serves the file beside the build for %s', async (pathname) => {
    const handler = createAppSchemeHandler({ webBuildDir: build.dir, api });
    const url = new URL(pathname, `${APP_SCHEME_ORIGIN}/`).toString();
    const response = await handler(new Request(url));
    const text = await response.text();
    expect(text).not.toContain('outside');
    expect([200, 404]).toContain(response.status);
    if (response.status === 200) expect(text).toContain('<title>App</title>');
    expect(api).not.toHaveBeenCalled();
  });

  it('resolves nothing outside the build, whatever the path says', () => {
    for (const pathname of attempts) {
      const file = resolveWebFile(build.dir, pathname);
      if (file !== null) expect(file.startsWith(`${path.resolve(build.dir)}${path.sep}`)).toBe(true);
    }
    expect(resolveWebFile(build.dir, '/%zz')).toBeNull();
    expect(resolveWebFile(build.dir, '/../index.html')).toBe(path.join(build.dir, 'index.html'));
  });

  it('a link in the build that points outside it serves nothing, a link inside it does', async () => {
    const handler = createAppSchemeHandler({ webBuildDir: build.dir, api });
    expect((await handler(new Request(`${APP_SCHEME_ORIGIN}/link.txt`))).status).toBe(404);
    expect((await handler(new Request(`${APP_SCHEME_ORIGIN}/linked-dir/leak.txt`))).status).toBe(404);
    const inside = await handler(new Request(`${APP_SCHEME_ORIGIN}/inside-link.js`));
    expect(inside.status).toBe(200);
    expect(await inside.text()).toBe('console.log(1)');
  });

  it('/api/.. and its spellings never reach a file: normalised they are pages, encoded they stay API calls', async () => {
    const handler = createAppSchemeHandler({ webBuildDir: build.dir, api });
    const normalised = await handler(new Request(new URL('/api/../secret.txt', `${APP_SCHEME_ORIGIN}/`).toString()));
    expect(normalised.status).toBe(404);
    expect(api).not.toHaveBeenCalled();
    const encoded = await handler(new Request(`${APP_SCHEME_ORIGIN}/api/..%2fsecret.txt`));
    expect(encoded.status).toBe(299);
    expect(api).toHaveBeenCalledTimes(1);
    const probe = await handler(new Request(`${APP_SCHEME_ORIGIN}/api/../../index.html`));
    expect(await probe.text()).toContain('<title>App</title>');
  });

  it('only GET and HEAD read files; a write method gets 405 and reads nothing', async () => {
    const handler = createAppSchemeHandler({ webBuildDir: build.dir, api });
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      expect((await handler(new Request(`${APP_SCHEME_ORIGIN}/index.html`, { method }))).status).toBe(405);
    }
  });

  it('GENFLOWLY_WEB_BUILD_DIR is read only by an unpackaged app, and a packaged one serves its own bundle alone', () => {
    const env = { GENFLOWLY_WEB_BUILD_DIR: '/tmp/anywhere/../../etc' };
    expect(resolveConfig({ target: 'production', isPackaged: true, env, webBuildDir: '/Applications/Unbiase Code.app/Contents/Resources/web' }).webBuildDir).toBe('/Applications/Unbiase Code.app/Contents/Resources/web');
    expect(resolveConfig({ target: 'production', isPackaged: true, env, webBuildDir: null }).webBuildDir).toBeNull();
    const unpackaged = resolveConfig({ target: 'local', isPackaged: false, env });
    expect(unpackaged.webBuildDir).toBe(env.GENFLOWLY_WEB_BUILD_DIR);
    // Whatever folder it names, the scheme serves that folder and nothing above it.
    expect(resolveWebFile(unpackaged.webBuildDir!, '/../passwd.txt')).toBe(path.join(path.resolve(env.GENFLOWLY_WEB_BUILD_DIR), 'passwd.txt'));
  });
});
