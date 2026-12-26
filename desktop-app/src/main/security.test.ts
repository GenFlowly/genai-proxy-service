import { resolveConfig, SIGN_IN_ORIGINS } from './config';
import { canOpenOutside, guardNavigation, GuardedContents, isAllowedUrl, originOf, permissionHandler, WEB_PREFERENCES } from './security';

const ALLOWED = ['http://localhost:3000', 'https://auth.genflowly.com', 'unbiase-app://app'];

function fakeContents() {
  const handlers: Record<string, (...args: never[]) => void> = {};
  let openHandler: ((details: { url: string }) => { action: 'deny' }) | undefined;
  const contents: GuardedContents = {
    on: ((event: string, listener: (...args: never[]) => void) => {
      handlers[event] = listener;
    }) as GuardedContents['on'],
    setWindowOpenHandler: (handler) => {
      openHandler = handler;
    },
  };
  return {
    contents,
    navigate(url: string) {
      const event = { preventDefault: jest.fn(), url };
      (handlers['will-navigate'] as unknown as (e: typeof event, u: string) => void)(event, url);
      return event;
    },
    redirect(url: string, isMainFrame = true) {
      const event = { preventDefault: jest.fn(), url, isMainFrame };
      (handlers['will-redirect'] as unknown as (e: typeof event, u: string) => void)(event, url);
      return event;
    },
    attachWebview() {
      const event = { preventDefault: jest.fn() };
      (handlers['will-attach-webview'] as unknown as (e: typeof event) => void)(event);
      return event;
    },
    openWindow(url: string) {
      return openHandler!({ url });
    },
  };
}

describe('WEB_PREFERENCES', () => {
  it('gives the page no Node, no preload, and isolation and the sandbox', () => {
    expect(WEB_PREFERENCES.nodeIntegration).toBe(false);
    expect(WEB_PREFERENCES.nodeIntegrationInSubFrames).toBe(false);
    expect(WEB_PREFERENCES.contextIsolation).toBe(true);
    expect(WEB_PREFERENCES.sandbox).toBe(true);
    expect(WEB_PREFERENCES.webviewTag).toBe(false);
    expect(WEB_PREFERENCES).not.toHaveProperty('preload');
  });

  it('is frozen, so nothing can loosen it at run time', () => {
    expect(Object.isFrozen(WEB_PREFERENCES)).toBe(true);
  });
});

describe('isAllowedUrl', () => {
  it.each([
    ['http://localhost:3000/agents', true],
    ['https://auth.genflowly.com/authorize?x=1', true],
    ['https://evil.example/', false],
    ['http://localhost:3001/', false],
    ['https://localhost:3000/', false],
    ['https://auth.genflowly.com.evil.example/', false],
    ['file:///etc/passwd', false],
    ['javascript:alert(1)', false],
    ['data:text/html,hi', false],
    ['not a url', false],
    ['unbiase-app://app/build/abc?x=1', true],
    ['unbiase-app://app', true],
    ['unbiase-app://other/build', false],
    ['unbiase-app://app.evil/build', false],
  ])('%s -> %s', (url, expected) => {
    expect(isAllowedUrl(url, ALLOWED)).toBe(expected);
  });

  it("spells the app scheme's origin, which the URL parser calls null", () => {
    expect(originOf(new URL('unbiase-app://app/build'))).toBe('unbiase-app://app');
    expect(originOf(new URL('https://genflowly.com/build'))).toBe('https://genflowly.com');
    expect(originOf(new URL('other-scheme://app/build'))).toBe('null');
  });
});

describe('canOpenOutside', () => {
  it.each([
    ['https://example.com/', true],
    ['http://example.com/', true],
    ['mailto:a@example.com', true],
    ['file:///Applications', false],
    ['javascript:alert(1)', false],
    ['smb://server/share', false],
    ['', false],
  ])('%s -> %s', (url, expected) => {
    expect(canOpenOutside(url)).toBe(expected);
  });
});

describe('guardNavigation', () => {
  it('lets the page move between allowed origins', () => {
    const fake = fakeContents();
    const opener = { openExternal: jest.fn() };
    guardNavigation(fake.contents, ALLOWED, opener);
    const event = fake.navigate('https://auth.genflowly.com/login');
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(opener.openExternal).not.toHaveBeenCalled();
  });

  it('keeps the window put and opens any other link once in the default browser', () => {
    const fake = fakeContents();
    const opener = { openExternal: jest.fn() };
    guardNavigation(fake.contents, ALLOWED, opener);
    const event = fake.navigate('https://example.com/page');
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(opener.openExternal).toHaveBeenCalledTimes(1);
    expect(opener.openExternal).toHaveBeenCalledWith('https://example.com/page');
  });

  it('blocks a file or script link without opening it anywhere', () => {
    const fake = fakeContents();
    const opener = { openExternal: jest.fn() };
    guardNavigation(fake.contents, ALLOWED, opener);
    for (const url of ['file:///etc/hosts', 'javascript:alert(1)']) {
      expect(fake.navigate(url).preventDefault).toHaveBeenCalled();
    }
    expect(opener.openExternal).not.toHaveBeenCalled();
  });

  it('denies every new window and opens its link in the default browser', () => {
    const fake = fakeContents();
    const opener = { openExternal: jest.fn() };
    guardNavigation(fake.contents, ALLOWED, opener);
    expect(fake.openWindow('https://example.com/new')).toEqual({ action: 'deny' });
    expect(fake.openWindow('http://localhost:3000/agents')).toEqual({ action: 'deny' });
    expect(opener.openExternal.mock.calls).toEqual([['https://example.com/new'], ['http://localhost:3000/agents']]);
  });

  it('checks a server redirect the same way: allowed origins stay, anything else opens outside', () => {
    const fake = fakeContents();
    const opener = { openExternal: jest.fn() };
    guardNavigation(fake.contents, ALLOWED, opener);
    expect(fake.redirect('https://auth.genflowly.com/u/login').preventDefault).not.toHaveBeenCalled();
    expect(fake.redirect('https://evil.example/phish').preventDefault).toHaveBeenCalledTimes(1);
    expect(opener.openExternal.mock.calls).toEqual([['https://evil.example/phish']]);
  });

  it("leaves a frame's own redirects to the frame", () => {
    const fake = fakeContents();
    const opener = { openExternal: jest.fn() };
    guardNavigation(fake.contents, ALLOWED, opener);
    expect(fake.redirect('https://idmsa.apple.com/frame', false).preventDefault).not.toHaveBeenCalled();
    expect(opener.openExternal).not.toHaveBeenCalled();
  });

  it('lets a takeover keep a navigation or new window, and the window stays put', () => {
    const fake = fakeContents();
    const opener = { openExternal: jest.fn() };
    const takeOver = jest.fn((url: string) => url.includes('/authorize'));
    guardNavigation(fake.contents, ALLOWED, opener, takeOver);
    expect(fake.navigate('https://auth.genflowly.com/authorize?state=s').preventDefault).toHaveBeenCalled();
    expect(fake.openWindow('https://auth.genflowly.com/authorize?state=t')).toEqual({ action: 'deny' });
    expect(opener.openExternal).not.toHaveBeenCalled();
    expect(fake.navigate('https://auth.genflowly.com/u/login').preventDefault).not.toHaveBeenCalled();
    expect(takeOver.mock.calls.map(([url]) => url)).toEqual([
      'https://auth.genflowly.com/authorize?state=s', 'https://auth.genflowly.com/authorize?state=t', 'https://auth.genflowly.com/u/login',
    ]);
  });

  it('never offers a server redirect to the takeover', () => {
    const fake = fakeContents();
    const takeOver = jest.fn(() => true);
    guardNavigation(fake.contents, ALLOWED, { openExternal: jest.fn() }, takeOver);
    fake.redirect('https://auth.genflowly.com/authorize?state=s');
    expect(takeOver).not.toHaveBeenCalled();
  });

  it('refuses webviews', () => {
    const fake = fakeContents();
    guardNavigation(fake.contents, ALLOWED, { openExternal: jest.fn() });
    expect(fake.attachWebview().preventDefault).toHaveBeenCalled();
  });
});

describe('permissionHandler', () => {
  const handler = permissionHandler(ALLOWED);
  const page = (url: string) => ({ getURL: () => url });

  it('grants a listed permission to our origin', () => {
    const callback = jest.fn();
    handler(page('http://localhost:3000/'), 'media', callback, { requestingUrl: 'http://localhost:3000/chat' });
    expect(callback).toHaveBeenCalledWith(true);
  });

  it('refuses a permission the run denies, such as notifications in hidden mode (UA-466)', () => {
    const callback = jest.fn();
    permissionHandler(ALLOWED, ['notifications'])(page('http://localhost:3000/'), 'notifications', callback, { requestingUrl: 'http://localhost:3000/' });
    expect(callback).toHaveBeenCalledWith(false);
    handler(page('http://localhost:3000/'), 'notifications', callback, { requestingUrl: 'http://localhost:3000/' });
    expect(callback).toHaveBeenLastCalledWith(true);
  });

  it('refuses a permission that is not listed', () => {
    const callback = jest.fn();
    handler(page('http://localhost:3000/'), 'geolocation', callback, { requestingUrl: 'http://localhost:3000/' });
    expect(callback).toHaveBeenCalledWith(false);
  });

  it('refuses a listed permission to another origin', () => {
    const callback = jest.fn();
    handler(page('https://evil.example/'), 'media', callback, { requestingUrl: 'https://evil.example/' });
    expect(callback).toHaveBeenCalledWith(false);
  });

  it('falls back to the page URL when the request has none', () => {
    const callback = jest.fn();
    handler(page('http://localhost:3000/'), 'notifications', callback);
    expect(callback).toHaveBeenCalledWith(true);
  });

  it("grants nothing to a sign-in page the live site's window may show, given the app's own origins (UA-711)", () => {
    const live = resolveConfig({ target: 'production', isPackaged: true, env: {} });
    const onLive = permissionHandler(live.appOrigins);
    for (const origin of SIGN_IN_ORIGINS) {
      for (const permission of ['media', 'clipboard-read', 'notifications', 'clipboard-sanitized-write', 'fullscreen']) {
        const callback = jest.fn();
        onLive(page(`${origin}/`), permission, callback, { requestingUrl: `${origin}/login` });
        expect(callback).toHaveBeenCalledWith(false);
      }
      expect(isAllowedUrl(`${origin}/`, live.allowedOrigins)).toBe(true);
    }
    const callback = jest.fn();
    onLive(page('https://genflowly.com/chat'), 'media', callback, { requestingUrl: 'https://genflowly.com/chat' });
    expect(callback).toHaveBeenCalledWith(true);
  });
});
