import crypto from 'crypto';
import { Auth0Target, SIGN_IN_SCOPE } from './config';

/** What the main process gets from Auth0's token endpoint. The refresh token rotates: keep the newest. */
export interface TokenSet {
  accessToken: string;
  /** When the access token stops working, ms since the epoch. */
  expiresAt: number;
  refreshToken: string | null;
  idToken: string | null;
}

/** The display fields of the person's ID token. */
export interface IdClaims {
  sub: string;
  name?: string;
  email?: string;
  picture?: string;
}

/** Auth0 answered the request with a refusal: `code` is its `error`, such as invalid_grant. */
export class Auth0Refused extends Error {
  constructor(readonly code: string, readonly status: number, description?: string) {
    super(description ? `${code}: ${description}` : code);
  }
}

/** Auth0 couldn't be reached: no answer, or no answer in time. */
export class Auth0Unreachable extends Error {}

/** The browser came back with a state this process never opened, or a second time for the same one. */
export class SignInRefused extends Error {}

export type Auth0Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) =>
  Promise<{ status: number; text(): Promise<string> }>;

export interface Auth0ClientOptions {
  /** Electron's network stack, none of whose answers is kept in the cache (main/netCache.ts). */
  fetch?: Auth0Fetch;
  /** Where the tenant answers; tests point it at a fake. */
  origin?: string;
  random?: (bytes: number) => Buffer;
  now?: () => number;
  timeoutMs?: number;
}

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = text ? JSON.parse(text) : null;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function base64url(bytes: Buffer): string {
  return bytes.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** The display fields of an ID token, read without checking its signature: it came straight from the tenant over TLS. */
export function decodeIdToken(idToken: string | null): IdClaims | null {
  if (!idToken) return null;
  const parts = idToken.split('.');
  if (parts.length < 2) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) as Record<string, unknown>;
    if (typeof payload.sub !== 'string' || !payload.sub) return null;
    const text = (key: string) => (typeof payload[key] === 'string' && (payload[key] as string) ? (payload[key] as string) : undefined);
    return { sub: payload.sub, name: text('name'), email: text('email'), picture: text('picture') };
  } catch {
    return null;
  }
}

interface Pending {
  state: string;
  verifier: string;
  redirectUri: string;
}

/**
 * Our Auth0 application, spoken to from the main process with PKCE (UA-446): the bundled page has no
 * Auth0 client, and a page on the app scheme has no origin Auth0 would answer. The verifier and the
 * state live here until the browser comes back; the code is exchanged once.
 */
export class Auth0Client {
  private readonly fetchImpl: Auth0Fetch;
  private readonly origin: string;
  private readonly random: (bytes: number) => Buffer;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private pending?: Pending;

  constructor(private readonly target: Auth0Target, options: Auth0ClientOptions = {}) {
    this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
    this.origin = options.origin ?? `https://${target.domain}`;
    this.random = options.random ?? ((bytes) => crypto.randomBytes(bytes));
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? 20_000;
  }

  /** Starts a sign-in: the URL to open in the browser, and the state the return must carry. A newer sign-in replaces an older one. */
  beginSignIn(redirectUri: string, scope = SIGN_IN_SCOPE): { authorizeUrl: string; state: string } {
    const verifier = base64url(this.random(32));
    const state = base64url(this.random(16));
    this.pending = { state, verifier, redirectUri };
    const query = new URLSearchParams({
      response_type: 'code',
      client_id: this.target.clientId,
      redirect_uri: redirectUri,
      scope,
      audience: this.target.audience,
      state,
      code_challenge: base64url(crypto.createHash('sha256').update(verifier).digest()),
      code_challenge_method: 'S256',
    });
    return { authorizeUrl: `${this.origin}/authorize?${query}`, state };
  }

  /** Whether a sign-in is waiting for the browser. */
  get signingIn(): boolean {
    return this.pending !== undefined;
  }

  /** Forgets a sign-in that won't come back. */
  cancelSignIn(): void {
    this.pending = undefined;
  }

  /** The code the browser brought back, for tokens. The state must be the pending sign-in's; the code is used once. */
  async exchange(code: string, state: string): Promise<TokenSet> {
    const pending = this.pending;
    if (!pending || pending.state !== state) throw new SignInRefused('This sign-in was not started by this app.');
    this.pending = undefined;
    return this.tokens({ grant_type: 'authorization_code', code, code_verifier: pending.verifier, redirect_uri: pending.redirectUri });
  }

  /** A new access token, and the rotated refresh token to keep instead of this one. */
  refresh(refreshToken: string): Promise<TokenSet> {
    return this.tokens({ grant_type: 'refresh_token', refresh_token: refreshToken });
  }

  /** Ends the refresh token's life at the tenant, on sign-out. A token already gone is no failure. */
  async revoke(refreshToken: string): Promise<void> {
    const response = await this.post('/oauth/revoke', { client_id: this.target.clientId, token: refreshToken });
    if (response.status >= 500) throw new Auth0Unreachable(`revoke: ${response.status}`);
  }

  private async tokens(grant: Record<string, string>): Promise<TokenSet> {
    const response = await this.post('/oauth/token', { client_id: this.target.clientId, ...grant });
    const text = await response.text().catch(() => '');
    const body = parseJson(text);
    if (response.status >= 500) throw new Auth0Unreachable(`token: ${response.status}`);
    if (response.status !== 200 || !body || typeof body.access_token !== 'string') {
      const code = typeof body?.error === 'string' ? body.error : `http_${response.status}`;
      throw new Auth0Refused(code, response.status, typeof body?.error_description === 'string' ? body.error_description : undefined);
    }
    const expiresIn = typeof body.expires_in === 'number' ? body.expires_in : 3600;
    return {
      accessToken: body.access_token,
      expiresAt: this.now() + expiresIn * 1000,
      refreshToken: typeof body.refresh_token === 'string' ? body.refresh_token : null,
      idToken: typeof body.id_token === 'string' ? body.id_token : null,
    };
  }

  private async post(path: string, form: Record<string, string>): Promise<{ status: number; text(): Promise<string> }> {
    try {
      return await this.fetchImpl(`${this.origin}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams(form).toString(),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new Auth0Unreachable((error as Error).name === 'TimeoutError' ? 'timed out' : 'no connection');
    }
  }
}
