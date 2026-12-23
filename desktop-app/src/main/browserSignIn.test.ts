import http from 'http';
import net from 'net';
import { BrowserSignIn, parseSignInRequest, SignInRequest, signInFailedPage, signInWaitingPage } from './browserSignIn';

const AUTH = 'https://auth.genflowly.com';
const APP = 'http://localhost:3000';

function authorize(params: Record<string, string>, origin = AUTH, path = '/authorize'): string {
  const query = new URLSearchParams({
    client_id: 'web', response_type: 'code', state: 'st4te', code_challenge: 'c', code_challenge_method: 'S256', ...params,
  });
  return `${origin}${path}?${query}`;
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

function get(port: number, path: string, method = 'GET'): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method }, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('parseSignInRequest', () => {
  it('takes our Auth0 asking for a code with a state, returning to this Mac', () => {
    const url = authorize({ redirect_uri: 'http://127.0.0.1:47103/callback' });
    expect(parseSignInRequest(url, AUTH)).toEqual({ authorizeUrl: url, port: 47103, state: 'st4te' });
  });

  it.each([
    ['another origin', authorize({ redirect_uri: 'http://127.0.0.1:47103/callback' }, 'https://evil.example')],
    ['another path', authorize({ redirect_uri: 'http://127.0.0.1:47103/callback' }, AUTH, '/u/login')],
    ['a token request', authorize({ redirect_uri: 'http://127.0.0.1:47103/callback', response_type: 'token' })],
    ['no state', authorize({ redirect_uri: 'http://127.0.0.1:47103/callback', state: '' })],
    ['a return to the web app', authorize({ redirect_uri: 'http://localhost:3000' })],
    ['a return to localhost by name', authorize({ redirect_uri: 'http://localhost:47103/callback' })],
    ['a return over https', authorize({ redirect_uri: 'https://127.0.0.1:47103/callback' })],
    ['a return to another path', authorize({ redirect_uri: 'http://127.0.0.1:47103/elsewhere' })],
    ['a return with its own query', authorize({ redirect_uri: 'http://127.0.0.1:47103/callback?x=1' })],
    ['a return with no port', authorize({ redirect_uri: 'http://127.0.0.1/callback' })],
    ['a return to a privileged port', authorize({ redirect_uri: 'http://127.0.0.1:443/callback' })],
    ['no return', authorize({})],
    ['not a URL', 'not a url'],
  ])('ignores %s', (_label, url) => {
    expect(parseSignInRequest(url, AUTH)).toBeNull();
  });
});

describe('BrowserSignIn', () => {
  let port: number;
  let request: SignInRequest;
  let opened: string[];
  let view: { waiting: jest.Mock; finish: jest.Mock; failed: jest.Mock };
  let signIn: BrowserSignIn;

  beforeEach(async () => {
    port = await freePort();
    request = { authorizeUrl: authorize({ redirect_uri: `http://127.0.0.1:${port}/callback` }), port, state: 'st4te' };
    opened = [];
    view = { waiting: jest.fn(), finish: jest.fn(), failed: jest.fn() };
    signIn = new BrowserSignIn({ appOrigin: APP, opener: { openExternal: (url) => void opened.push(url) }, view });
  });

  afterEach(() => signIn.cancel());

  it('opens the sign-in in the browser and shows the waiting page', async () => {
    await signIn.start(request);
    expect(opened).toEqual([request.authorizeUrl]);
    expect(view.waiting).toHaveBeenCalledWith(request);
    expect(signIn.isWaiting()).toBe(true);
  });

  it('takes the return with its state, sends the code to the web app, then stops listening', async () => {
    await signIn.start(request);
    const reply = await get(port, '/callback?code=c0de&state=st4te&extra=dropped');
    expect(reply.status).toBe(200);
    expect(reply.body).toContain("You're signed in");
    expect(view.finish).toHaveBeenCalledWith(`${APP}/?code=c0de&state=st4te`);
    await new Promise((resolve) => setImmediate(resolve));
    expect(signIn.isWaiting()).toBe(false);
    await expect(get(port, '/callback?code=c0de&state=st4te')).rejects.toThrow(/ECONNREFUSED/);
  });

  it('passes a refused sign-in on to the web app, which shows it', async () => {
    await signIn.start(request);
    const reply = await get(port, '/callback?error=access_denied&error_description=No%20thanks&state=st4te');
    expect(reply.status).toBe(200);
    expect(reply.body).toContain("Sign-in didn't finish");
    expect(view.finish).toHaveBeenCalledWith(`${APP}/?state=st4te&error=access_denied&error_description=No+thanks`);
  });

  it.each([
    ['a wrong state', '/callback?code=c0de&state=other'],
    ['no state', '/callback?code=c0de'],
    ['neither a code nor an error', '/callback?state=st4te'],
  ])('refuses %s and keeps waiting', async (_label, path) => {
    await signIn.start(request);
    const reply = await get(port, path);
    expect(reply.status).toBe(400);
    expect(view.finish).not.toHaveBeenCalled();
    expect(signIn.isWaiting()).toBe(true);
  });

  it('answers only GET /callback', async () => {
    await signIn.start(request);
    expect((await get(port, '/')).status).toBe(404);
    expect((await get(port, '/callback?code=c0de&state=st4te', 'POST')).status).toBe(404);
    expect(view.finish).not.toHaveBeenCalled();
  });

  it("says so when another app holds the port, and doesn't open the browser", async () => {
    const holder = net.createServer().listen(port, '127.0.0.1');
    await new Promise((resolve) => holder.once('listening', resolve));
    try {
      await signIn.start(request);
      expect(view.failed).toHaveBeenCalledWith(request, `Another app on this Mac is using port ${port}. Quit it, then try again.`);
      expect(opened).toEqual([]);
      expect(signIn.isWaiting()).toBe(false);
    } finally {
      await new Promise((resolve) => holder.close(resolve));
    }
  });

  it('a newer sign-in replaces one still waiting, and only its state is taken', async () => {
    await signIn.start(request);
    const again = { ...request, state: 'n3wer' };
    await signIn.start(again);
    expect((await get(port, '/callback?code=c0de&state=st4te')).status).toBe(400);
    expect((await get(port, '/callback?code=c0de&state=n3wer')).status).toBe(200);
    expect(opened).toHaveLength(2);
  });

  it('a newer sign-in on the same port keeps listening there, so a port macOS still holds for a moment cannot fail it', async () => {
    await signIn.start(request);
    const stillTaken = jest.spyOn(http.Server.prototype, 'listen').mockImplementation(function (this: http.Server) {
      process.nextTick(() => this.emit('error', Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' })));
      return this;
    });
    try {
      const again = { ...request, state: 'n3wer' };
      await signIn.start(again);
      expect(stillTaken).not.toHaveBeenCalled();
      expect(view.failed).not.toHaveBeenCalled();
      expect(view.waiting).toHaveBeenLastCalledWith(again);
      expect(opened).toEqual([request.authorizeUrl, again.authorizeUrl]);
    } finally {
      stillTaken.mockRestore();
    }
    expect((await get(port, '/callback?code=c0de&state=st4te')).status).toBe(400);
    expect((await get(port, '/callback?code=c0de&state=n3wer')).status).toBe(200);
    expect(view.finish).toHaveBeenCalledWith(`${APP}/?code=c0de&state=n3wer`);
  });

  it('a newer sign-in on another port moves the return page there', async () => {
    await signIn.start(request);
    const otherPort = await freePort();
    const moved = { authorizeUrl: authorize({ redirect_uri: `http://127.0.0.1:${otherPort}/callback` }), port: otherPort, state: 'n3wer' };
    await signIn.start(moved);
    await expect(get(port, '/callback?code=c0de&state=st4te')).rejects.toThrow(/ECONNREFUSED/);
    expect((await get(otherPort, '/callback?code=c0de&state=n3wer')).status).toBe(200);
    expect(opened).toEqual([request.authorizeUrl, moved.authorizeUrl]);
  });

  it('a sign-in started again keeps its full time limit from then on', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    try {
      const timed = new BrowserSignIn({ appOrigin: APP, opener: { openExternal: () => undefined }, view, timeoutMs: 1000 });
      await timed.start(request);
      jest.advanceTimersByTime(600);
      await timed.start({ ...request, state: 'n3wer' });
      jest.advanceTimersByTime(600);
      expect(timed.isWaiting()).toBe(true);
      jest.advanceTimersByTime(400);
      expect(timed.isWaiting()).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('stops waiting after the time limit', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    try {
      const timed = new BrowserSignIn({ appOrigin: APP, opener: { openExternal: () => undefined }, view, timeoutMs: 1000 });
      await timed.start(request);
      expect(timed.isWaiting()).toBe(true);
      jest.advanceTimersByTime(1000);
      expect(timed.isWaiting()).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('the window pages', () => {
  const request: SignInRequest = { authorizeUrl: `${AUTH}/authorize?state=s&a=1`, port: 47103, state: 's' };
  const decode = (url: string) => decodeURIComponent(url.slice(url.indexOf(',') + 1));

  it('waiting: says where to sign in, and offers to open it again or cancel', () => {
    const html = decode(signInWaitingPage(request, APP));
    expect(html).toContain('Finish signing in in your browser');
    expect(html).toContain(`href="${AUTH}/authorize?state=s&amp;a=1">Open the sign-in page again`);
    expect(html).toContain(`href="${APP}">Cancel`);
  });

  it('failed: gives the reason, a retry and a way back', () => {
    const html = decode(signInFailedPage(request, 'Port busy.', APP));
    expect(html).toContain("Couldn't start signing in");
    expect(html).toContain('Port busy.');
    expect(html).toContain('>Try again<');
    expect(html).toContain(`href="${APP}">Back`);
  });
});

describe('BrowserSignIn.collect', () => {
  const request = (port: number, state = 'st4te'): SignInRequest => ({ authorizeUrl: authorize({ state, redirect_uri: `http://127.0.0.1:${port}/callback` }), port, state });

  function views() {
    return { waiting: jest.fn(), finish: jest.fn(), failed: jest.fn() };
  }

  it('opens the sign-in, hands the code and state back, and returns the window to the app', async () => {
    const port = await freePort();
    const view = views();
    const opener = { openExternal: jest.fn() };
    const signIn = new BrowserSignIn({ appOrigin: APP, opener, view });
    const collected = signIn.collect(request(port));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(opener.openExternal).toHaveBeenCalledTimes(1);
    expect(view.waiting).toHaveBeenCalledTimes(1);
    const answered = await get(port, '/callback?code=c0de&state=st4te&scope=openid&extra=dropped');
    expect(answered.status).toBe(200);
    expect(await collected).toEqual({ code: 'c0de', state: 'st4te' });
    expect(view.finish).toHaveBeenCalledWith(`${APP}/`);
    expect(signIn.isWaiting()).toBe(false);
  });

  it('passes on Auth0’s error, and rejects when cancelled or replaced', async () => {
    const port = await freePort();
    const view = views();
    const signIn = new BrowserSignIn({ appOrigin: APP, opener: { openExternal: jest.fn() }, view });
    const first = signIn.collect(request(port, 'one'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = signIn.collect(request(port, 'two'));
    await expect(first).rejects.toThrow('A newer sign-in replaced this one.');
    await get(port, '/callback?error=access_denied&error_description=No&state=two');
    expect(await second).toEqual({ error: 'access_denied', error_description: 'No', state: 'two' });
    const third = signIn.collect(request(port, 'three'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await signIn.cancel();
    await expect(third).rejects.toThrow('The sign-in was cancelled.');
  });

  it('rejects when the return page cannot start', async () => {
    const port = await freePort();
    const blocker = http.createServer().listen(port, '127.0.0.1');
    await new Promise((resolve) => blocker.once('listening', resolve));
    const view = views();
    const signIn = new BrowserSignIn({ appOrigin: APP, opener: { openExternal: jest.fn() }, view });
    try {
      await expect(signIn.collect(request(port))).rejects.toThrow("The sign-in couldn't start.");
      expect(view.failed).toHaveBeenCalledTimes(1);
    } finally {
      await new Promise((resolve) => blocker.close(resolve));
    }
  });
});
