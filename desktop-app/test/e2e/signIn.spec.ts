import { expect, test } from '@playwright/test';
import net from 'net';
import { FakeServer } from '../fake-server/fakeServer';
import { closeApp, externalOpens, launchApp, LaunchedApp, LIVE, recordExternalOpens, screenshotOnFailure } from './app';

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

/** What the web app asks for when it signs in from the Mac app, against the test page's own origin. */
function signInUrl(origin: string, port: number, state: string): string {
  const query = new URLSearchParams({
    client_id: 'web', response_type: 'code', state, code_challenge: 'c', code_challenge_method: 'S256',
    redirect_uri: `http://127.0.0.1:${port}/callback`,
  });
  return `${origin}/authorize?${query}`;
}

test.describe('Signing in through the browser, CI mode', () => {
  test.skip(LIVE, 'CI mode only');

  let server: FakeServer;
  let launched: LaunchedApp | undefined;
  let port: number;

  test.beforeEach(async () => {
    server = await new FakeServer().start();
    port = await freePort();
    launched = await launchApp({ startUrl: `${server.url}/` });
    await recordExternalOpens(launched.app);
  });

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
    await closeApp(launched?.app);
    launched = undefined;
    await server.stop();
  });

  const startSignIn = async (state: string, how: 'navigate' | 'window.open' = 'navigate') => {
    const url = signInUrl(server.url, port, state);
    // Started just after evaluate returns: the app moves the window to the waiting page at once,
    // and that navigation would otherwise end the page evaluate is still answering from.
    await launched!.window.evaluate(([target, mode]) => {
      setTimeout(() => {
        if (mode === 'navigate') window.location.href = target;
        else window.open(target);
      }, 0);
    }, [url, how] as const);
    return url;
  };
  const title = () => launched!.window.evaluate(() => document.title).catch(() => '');

  test('opens the sign-in in the browser and shows the waiting page', async () => {
    const url = await startSignIn('st4te');
    await expect.poll(() => externalOpens(launched!.app)).toEqual([url]);
    await expect.poll(title).toBe('Finish signing in in your browser');
    expect(server.requestsTo('/authorize')).toHaveLength(0);
  });

  test('a sign-in the page opens in a new window goes to the browser too', async () => {
    const url = await startSignIn('st4te', 'window.open');
    await expect.poll(() => externalOpens(launched!.app)).toEqual([url]);
    await expect.poll(title).toBe('Finish signing in in your browser');
    expect(launched!.app.windows()).toHaveLength(1);
  });

  test('the return with its state lands the window on the web app with the code', async () => {
    await startSignIn('st4te');
    await expect.poll(title).toBe('Finish signing in in your browser');
    const reply = await fetch(`http://127.0.0.1:${port}/callback?code=c0de&state=st4te`);
    expect(reply.status).toBe(200);
    expect(await reply.text()).toContain("You're signed in");
    await expect.poll(() => launched!.window.url()).toBe(`${server.url}/?code=c0de&state=st4te`);
    await expect(fetch(`http://127.0.0.1:${port}/callback?code=c0de&state=st4te`)).rejects.toThrow();
  });

  test('a return with the wrong state changes nothing', async () => {
    await startSignIn('st4te');
    await expect.poll(title).toBe('Finish signing in in your browser');
    const reply = await fetch(`http://127.0.0.1:${port}/callback?code=stolen&state=guessed`);
    expect(reply.status).toBe(400);
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await title()).toBe('Finish signing in in your browser');
  });

  test('"Open the sign-in page again" opens it again, and the newest state is the one taken', async () => {
    const url = await startSignIn('st4te');
    await expect.poll(title).toBe('Finish signing in in your browser');
    await launched!.window.evaluate(() => {
      const again = Array.from(document.querySelectorAll('a')).find((a) => a.textContent === 'Open the sign-in page again');
      window.location.href = again!.href;
    });
    await expect.poll(() => externalOpens(launched!.app)).toEqual([url, url]);
    expect((await fetch(`http://127.0.0.1:${port}/callback?code=c0de&state=st4te`)).status).toBe(200);
    await expect.poll(() => launched!.window.url()).toBe(`${server.url}/?code=c0de&state=st4te`);
  });

  test('"Cancel" goes back to the web app', async () => {
    await startSignIn('st4te');
    await expect.poll(title).toBe('Finish signing in in your browser');
    await launched!.window.evaluate(() => {
      const cancel = Array.from(document.querySelectorAll('a')).find((a) => a.textContent === 'Cancel');
      window.location.href = cancel!.href;
    });
    await expect.poll(title).toBe('Stub');
  });

  test('says so, with a way back, when another app holds the port', async () => {
    const holder = net.createServer().listen(port, '127.0.0.1');
    await new Promise((resolve) => holder.once('listening', resolve));
    try {
      await startSignIn('st4te');
      await expect.poll(title).toBe("Couldn't start signing in");
      expect(await launched!.window.evaluate(() => document.body.innerText)).toContain(`using port ${port}`);
      expect(await externalOpens(launched!.app)).toEqual([]);
    } finally {
      await new Promise((resolve) => holder.close(resolve));
    }
  });

  test('a sign-in returning anywhere but this Mac stays an ordinary navigation', async () => {
    await launched!.window.evaluate((origin) => {
      window.location.href = `${origin}/second?redirect_uri=http://127.0.0.1:1/callback`;
    }, server.url);
    await expect.poll(title).toBe('Second');
    expect(await externalOpens(launched!.app)).toEqual([]);
  });
});
