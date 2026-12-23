import vm from 'vm';
import { inPlaceScript, navigateTo, OpenOptions, PageContents, pageUrl } from './navigation';

const config = { startUrl: 'https://genflowly.com', appOrigins: ['https://genflowly.com', 'https://www.genflowly.com'] };

function contents(url: string, script: () => Promise<unknown> = async () => undefined): PageContents & { executeJavaScript: jest.Mock; loadURL: jest.Mock } {
  return { getURL: () => url, executeJavaScript: jest.fn(script), loadURL: jest.fn(async () => undefined) };
}

describe('pageUrl', () => {
  it("puts the path on the web app's start origin", () => {
    expect(pageUrl('/build', 'https://genflowly.com')).toBe('https://genflowly.com/build');
    expect(pageUrl('/chat', 'http://127.0.0.1:5555/stub')).toBe('http://127.0.0.1:5555/chat');
    expect(pageUrl('/build/abc', 'unbiase-app://app/')).toBe('unbiase-app://app/build/abc');
  });

  it("refuses a path that would leave the app scheme's page", () => {
    expect(() => pageUrl('//other/build', 'unbiase-app://app/')).toThrow('Not a page of the web app');
    expect(() => pageUrl('https://genflowly.com/build', 'unbiase-app://app/')).toThrow('Not a page of the web app');
  });

  it.each(['//example.com/build', '/\\example.com', 'https://example.com/build', 'build', 'javascript:alert(1)'])('refuses %s', (path) => {
    expect(() => pageUrl(path, 'https://genflowly.com')).toThrow('Not a page of the web app');
  });
});

describe('inPlaceScript', () => {
  /**
   * Runs the script against a stand-in for the page's globals, its sessionStorage holding `stored`,
   * returning its value, what it did, and the page's globals after.
   */
  function run(path: string, stored: Record<string, unknown> = {}, sessionStorage: { getItem: jest.Mock } = { getItem: jest.fn((key: string) => stored[key] ?? null) }, options: OpenOptions = {}) {
    const page = {
      history: { pushState: jest.fn() },
      dispatchEvent: jest.fn(),
      PopStateEvent: class { constructor(readonly type: string) {} },
      sessionStorage,
    };
    const value: unknown = vm.runInNewContext(inPlaceScript(path, options), page);
    return { value, pushState: page.history.pushState, dispatchEvent: page.dispatchEvent, getItem: sessionStorage.getItem, globals: Object.keys(page) };
  }
  const CHAT_KEY = 'unbiase:lastConversationPath:chat';
  const BUILD_KEY = 'unbiase:lastConversationPath:build';

  it('pushes the path and tells the router, and gives nothing back', () => {
    const { value, pushState, dispatchEvent } = run('/build');
    expect(pushState).toHaveBeenCalledWith({}, '', '/build');
    expect(dispatchEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'popstate' }));
    expect(value).toBeUndefined();
  });

  it('passes the path as a string literal, never as code', () => {
    const path = "/x'); alert(1); ('\"</script>\u2028";
    expect(run(path).pushState).toHaveBeenCalledWith({}, '', path);
  });

  it.each([
    ['/chat', { [CHAT_KEY]: '/chat/C1', [BUILD_KEY]: '/build/B1' }, '/chat/C1'],
    ['/build', { [CHAT_KEY]: '/chat/C1', [BUILD_KEY]: '/build/B1' }, '/build/B1'],
    ['/chat', { [BUILD_KEY]: '/build/B1' }, '/chat'],
    ['/build', {}, '/build'],
  ])('%s goes back to the conversation the page remembers for it (%j)', (path, stored, pushed) => {
    const { value, pushState, dispatchEvent, globals } = run(path, stored);
    expect(pushState).toHaveBeenCalledWith({}, '', pushed);
    expect(dispatchEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'popstate' }));
    expect(value).toBeUndefined();
    // Nothing of the script's is left on the page.
    expect(globals).toEqual(['history', 'dispatchEvent', 'PopStateEvent', 'sessionStorage']);
  });

  it.each([
    ['the other space', '/build', '/chat/C1'],
    ['the other space', '/chat', '/build/B1'],
    ['a bare page', '/chat', '/chat/'],
    ['a deeper path', '/chat', '/chat/C1/edit'],
    ['a query', '/chat', '/chat/C1?x=1'],
    ['a fragment', '/build', '/build/B1#x'],
    ['another origin', '/chat', 'https://example.com/chat/C1'],
    ['a protocol-relative URL', '/chat', '//example.com/chat/C1'],
    ['a script', '/chat', 'javascript:alert(1)//chat/C1'],
    ['a path with it in the middle', '/build', '/x/build/B1'],
    ['a number', '/chat', 42],
    ['an object', '/chat', { toString: () => '/chat/C1' }],
  ])('ignores %s in the remembered value (%s, %j)', (_name, path, value) => {
    const key = path === '/chat' ? CHAT_KEY : BUILD_KEY;
    expect(run(path, { [key]: value }).pushState).toHaveBeenCalledWith({}, '', path);
  });

  it.each(['/chat', '/build'])('starts a new chat on %s when the open is fresh: the bare page, nothing remembered read (UA-562)', (path) => {
    const stored: Record<string, string> = { [CHAT_KEY]: '/chat/C1', [BUILD_KEY]: '/build/B1' };
    const sessionStorage = { getItem: jest.fn((key: string) => stored[key] ?? null) };
    const { pushState, getItem, dispatchEvent } = run(path, stored, sessionStorage, { fresh: true });
    expect(pushState).toHaveBeenCalledWith({}, '', path);
    expect(dispatchEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'popstate' }));
    expect(getItem).not.toHaveBeenCalled();
    expect(inPlaceScript(path, { fresh: true })).toBe(`history.pushState({}, '', ${JSON.stringify(path)}); dispatchEvent(new PopStateEvent('popstate')); void 0;`);
  });

  it('opens the bare page when the page keeps its storage to itself', () => {
    const { pushState } = run('/chat', {}, { getItem: jest.fn(() => { throw new Error('SecurityError'); }) });
    expect(pushState).toHaveBeenCalledWith({}, '', '/chat');
  });

  it.each(['/memory', '/agents', '/chat/C2', '/build/B2'])('reads nothing remembered for %s', (path) => {
    const { pushState, getItem } = run(path, { [CHAT_KEY]: '/chat/C1', [BUILD_KEY]: '/build/B1' });
    expect(pushState).toHaveBeenCalledWith({}, '', path);
    expect(getItem).not.toHaveBeenCalled();
  });

  it('puts the remembered key and pattern in as string literals', () => {
    expect(inPlaceScript('/chat')).toContain(JSON.stringify(CHAT_KEY));
    expect(inPlaceScript('/build')).toContain(JSON.stringify('^/build/[^/?#]+$'));
    expect(inPlaceScript('/memory')).toBe(`history.pushState({}, '', "/memory"); dispatchEvent(new PopStateEvent('popstate')); void 0;`);
  });

  it.each(['constructor', '__proto__'])('reads nothing remembered for %s, an Object property', (path) => {
    const { pushState, getItem } = run(path);
    expect(pushState).toHaveBeenCalledWith({}, '', path);
    expect(getItem).not.toHaveBeenCalled();
  });
});

describe('navigateTo', () => {
  it.each(['https://genflowly.com/chat/C1', 'https://www.genflowly.com/agents'])('changes page in place on the web app (%s)', async (url) => {
    const page = contents(url);
    await navigateTo(page, '/build', config);
    expect(page.executeJavaScript).toHaveBeenCalledWith(inPlaceScript('/build'));
    expect(page.loadURL).not.toHaveBeenCalled();
  });

  it.each([
    ['the sign-in page', 'https://auth.genflowly.com/authorize?client_id=x'],
    ['the error page', 'data:text/html;charset=utf-8,%3Ch1%3ECan%27t%20reach%3C%2Fh1%3E'],
    ['a new window', ''],
    ['another site', 'https://example.com/build'],
  ])('loads the page from %s', async (_name, url) => {
    const page = contents(url);
    await navigateTo(page, '/build', config);
    expect(page.executeJavaScript).not.toHaveBeenCalled();
    expect(page.loadURL).toHaveBeenCalledWith('https://genflowly.com/build');
  });

  it('passes a fresh open on to the page (UA-562)', async () => {
    const page = contents('https://genflowly.com/chat/C1');
    await navigateTo(page, '/chat', config, { fresh: true });
    expect(page.executeJavaScript).toHaveBeenCalledWith(inPlaceScript('/chat', { fresh: true }));
    expect(page.loadURL).not.toHaveBeenCalled();
  });

  it("loads the page when the web app's page couldn't take it in place", async () => {
    const page = contents('https://genflowly.com/chat', async () => {
      throw new Error('Script failed to execute');
    });
    await navigateTo(page, '/memory', config);
    expect(page.loadURL).toHaveBeenCalledWith('https://genflowly.com/memory');
  });

  it("never runs or loads anything for a path off the web app's origin", async () => {
    const page = contents('https://genflowly.com/chat');
    await expect(navigateTo(page, '//example.com/build', config)).rejects.toThrow('Not a page of the web app');
    expect(page.executeJavaScript).not.toHaveBeenCalled();
    expect(page.loadURL).not.toHaveBeenCalled();
  });
});
