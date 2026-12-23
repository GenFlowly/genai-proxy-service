import http from 'http';
import type { AddressInfo } from 'net';
import { idToken } from '../../test/idToken';
import { Auth0Client, Auth0Refused, Auth0Unreachable, decodeIdToken, SignInRefused } from './auth0';

const TARGET = { domain: 'auth.example.com', clientId: 'client-1', audience: 'https://api.example.com' };
const REDIRECT = 'http://127.0.0.1:47103/callback';

interface Call {
  path: string;
  form: URLSearchParams;
  headers: http.IncomingHttpHeaders;
}

/** A stand-in for Auth0's token and revoke endpoints, with the refresh token rotating on each refresh. */
class FakeAuth0 {
  readonly calls: Call[] = [];
  refused: { status: number; error: string; description?: string } | null = null;
  down = false;
  rotation = 0;
  private server!: http.Server;
  origin = '';

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        if (this.down) {
          req.socket.destroy();
          return;
        }
        const form = new URLSearchParams(body);
        this.calls.push({ path: req.url ?? '', form, headers: req.headers });
        if (req.url === '/oauth/revoke') {
          res.writeHead(200).end();
          return;
        }
        if (this.refused) {
          res.writeHead(this.refused.status, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: this.refused.error, error_description: this.refused.description }));
          return;
        }
        this.rotation++;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          access_token: ['at', form.get('grant_type'), this.rotation].join('-'),
          refresh_token: `rt-${this.rotation}`,
          id_token: idToken({ sub: 'auth0|u1', name: 'Neel', email: 'n@example.com', picture: 'https://img.example/n.png' }),
          expires_in: 3600,
          token_type: 'Bearer',
        }));
      });
    });
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.origin = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

describe('Auth0Client', () => {
  const auth0 = new FakeAuth0();
  let client: Auth0Client;
  const now = 1_700_000_000_000;

  beforeAll(() => auth0.start());
  afterAll(() => auth0.stop());
  beforeEach(() => {
    auth0.calls.length = 0;
    auth0.refused = null;
    auth0.down = false;
    auth0.rotation = 0;
    client = new Auth0Client(TARGET, { origin: auth0.origin, now: () => now, timeoutMs: 2_000 });
  });

  it('starts a sign-in with PKCE: a code challenge, the state, our audience and the return page', () => {
    const { authorizeUrl, state } = client.beginSignIn(REDIRECT);
    const url = new URL(authorizeUrl);
    expect(url.origin + url.pathname).toBe(`${auth0.origin}/authorize`);
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code',
      client_id: 'client-1',
      redirect_uri: REDIRECT,
      scope: 'openid profile email offline_access',
      audience: 'https://api.example.com',
      state,
      code_challenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
      code_challenge_method: 'S256',
    });
    expect(state).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(client.signingIn).toBe(true);
    expect(client.beginSignIn(REDIRECT).state).not.toBe(state);
  });

  it('exchanges the code once, with the verifier, for tokens and the claims', async () => {
    const { state } = client.beginSignIn(REDIRECT);
    const tokens = await client.exchange('the-code', state);
    expect(tokens).toEqual({ accessToken: 'at-authorization_code-1', expiresAt: now + 3_600_000, refreshToken: 'rt-1', idToken: expect.any(String) });
    expect(decodeIdToken(tokens.idToken)).toEqual({ sub: 'auth0|u1', name: 'Neel', email: 'n@example.com', picture: 'https://img.example/n.png' });
    const [call] = auth0.calls;
    expect(call.path).toBe('/oauth/token');
    expect(call.headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(Object.fromEntries(call.form)).toEqual({
      client_id: 'client-1', grant_type: 'authorization_code', code: 'the-code', code_verifier: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), redirect_uri: REDIRECT,
    });
    expect(client.signingIn).toBe(false);
    await expect(client.exchange('the-code', state)).rejects.toThrow(SignInRefused);
    expect(auth0.calls).toHaveLength(1);
  });

  it('refuses a return whose state is not the pending sign-in’s, keeping the sign-in open', async () => {
    const { state } = client.beginSignIn(REDIRECT);
    await expect(client.exchange('code', `${state}x`)).rejects.toThrow(SignInRefused);
    await expect(client.exchange('code', '')).rejects.toThrow(SignInRefused);
    expect(auth0.calls).toHaveLength(0);
    expect(client.signingIn).toBe(true);
    client.cancelSignIn();
    await expect(client.exchange('code', state)).rejects.toThrow(SignInRefused);
  });

  it('refreshes with the refresh token and gets the rotated one back', async () => {
    const tokens = await client.refresh('rt-old');
    expect(tokens.accessToken).toBe('at-refresh_token-1');
    expect(tokens.refreshToken).toBe('rt-1');
    expect(Object.fromEntries(auth0.calls[0].form)).toEqual({ client_id: 'client-1', grant_type: 'refresh_token', refresh_token: 'rt-old' });
  });

  it("names Auth0's refusal, such as invalid_grant", async () => {
    auth0.refused = { status: 403, error: 'invalid_grant', description: 'Unknown or invalid refresh token.' };
    const failure = await client.refresh('rt-gone').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Auth0Refused);
    expect((failure as Auth0Refused).code).toBe('invalid_grant');
    expect((failure as Auth0Refused).status).toBe(403);
    expect((failure as Error).message).toBe('invalid_grant: Unknown or invalid refresh token.');
  });

  it("says when Auth0 can't be reached, or answers with its own failure", async () => {
    auth0.down = true;
    await expect(client.refresh('rt')).rejects.toThrow(Auth0Unreachable);
    auth0.down = false;
    auth0.refused = { status: 503, error: 'temporarily_unavailable' };
    await expect(client.refresh('rt')).rejects.toThrow(Auth0Unreachable);
    const unreachable = new Auth0Client(TARGET, { origin: 'http://127.0.0.1:9', timeoutMs: 1_000 });
    await expect(unreachable.refresh('rt')).rejects.toThrow(Auth0Unreachable);
  });

  it('revokes the refresh token with the client id', async () => {
    await client.revoke('rt-1');
    expect(auth0.calls[0].path).toBe('/oauth/revoke');
    expect(Object.fromEntries(auth0.calls[0].form)).toEqual({ client_id: 'client-1', token: 'rt-1' });
  });

  it('speaks to the target’s own domain over https when no origin is given', () => {
    const live = new Auth0Client(TARGET);
    expect(live.beginSignIn(REDIRECT).authorizeUrl).toMatch(/^https:\/\/auth\.example\.com\/authorize\?/);
  });
});

describe('decodeIdToken', () => {
  it('reads the display fields and refuses anything that is not a token with a subject', () => {
    expect(decodeIdToken(idToken({ sub: 'u', email: 'e@x', name: '' }))).toEqual({ sub: 'u', name: undefined, email: 'e@x', picture: undefined });
    expect(decodeIdToken(idToken({ name: 'no subject' }))).toBeNull();
    expect(decodeIdToken('not.a-token')).toBeNull();
    expect(decodeIdToken('x')).toBeNull();
    expect(decodeIdToken(null)).toBeNull();
  });
});
