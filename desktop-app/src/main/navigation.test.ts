import vm from 'vm';
import { inPlaceScript, navigateTo, PageContents, pageUrl } from './navigation';

const config = { startUrl: 'https://genflowly.com', appOrigins: ['https://genflowly.com', 'https://www.genflowly.com'] };

function contents(url: string, script: () => Promise<unknown> = async () => undefined): PageContents & { executeJavaScript: jest.Mock; loadURL: jest.Mock } {
  return { getURL: () => url, executeJavaScript: jest.fn(script), loadURL: jest.fn(async () => undefined) };
}

describe('pageUrl', () => {
  it("puts the path on the web app's start origin", () => {
    expect(pageUrl('/build', 'https://genflowly.com')).toBe('https://genflowly.com/build');
    expect(pageUrl('/chat', 'http://127.0.0.1:5555/stub')).toBe('http://127.0.0.1:5555/chat');
  });

  it.each(['//example.com/build', '/\\example.com', 'https://example.com/build', 'build', 'javascript:alert(1)'])('refuses %s', (path) => {
    expect(() => pageUrl(path, 'https://genflowly.com')).toThrow('Not a page of the web app');
  });
});

describe('inPlaceScript', () => {
  /** Runs the script against a stand-in for the page's globals, returning its value and what it did. */
  function run(path: string) {
    const page = { history: { pushState: jest.fn() }, dispatchEvent: jest.fn(), PopStateEvent: class { constructor(readonly type: string) {} } };
    const value: unknown = vm.runInNewContext(inPlaceScript(path), page);
    return { value, pushState: page.history.pushState, dispatchEvent: page.dispatchEvent };
  }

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
