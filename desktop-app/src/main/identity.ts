import { saysAccountGone } from '../facade/accountGone';
import type { HostIdentity, HostUser } from '../facade/types';
import { describeError, LogFields } from '../runner/log';
import { Auth0Refused, Auth0Unreachable, decodeIdToken, IdClaims, SignInRefused, TokenSet } from './auth0';
import { APP_SECRET_NAMES, AppSecretStore } from './appSecrets';

/** What `identity.json` holds: who is signed in, for the window and the menus; never a token. */
export interface IdentityRecord {
  version: 1;
  user: HostUser | null;
  /** The account is gone from our server (404 or 410 with a good token); its data on this Mac stays until removed. */
  detached: boolean;
  signedInAt: string | null;
  /** The account's data was removed from this Mac and the sign-out hasn't ended: the next start ends it. */
  leaving?: true;
}

export const EMPTY_IDENTITY_RECORD: IdentityRecord = { version: 1, user: null, detached: false, signedInAt: null };

/** What the browser brought back to the return page. */
export interface SignInReturn {
  code?: string;
  state?: string;
  error?: string;
  error_description?: string;
}

/** The person's own words for a sign-in that didn't finish. */
export class SignInFailed extends Error {}

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface IdentityDeps {
  auth0: {
    beginSignIn(redirectUri: string): { authorizeUrl: string; state: string };
    exchange(code: string, state: string): Promise<TokenSet>;
    refresh(refreshToken: string): Promise<TokenSet>;
    revoke(refreshToken: string): Promise<void>;
    cancelSignIn(): void;
  };
  secrets: AppSecretStore;
  record: { read(): IdentityRecord; write(record: IdentityRecord): void };
  redirectUri: string;
  /** Opens the sign-in in the browser and waits for its return on the return page. */
  browser(authorizeUrl: string, state: string): Promise<SignInReturn>;
  /** Tells our server who signed in (POST /api/v1/onboard, as the web app does); the account comes back. */
  onboard(accessToken: string, claims: IdClaims | null): Promise<{ status: number; body: unknown }>;
  log(event: string, fields?: LogFields): void;
  /** An interactive sign-in finished (never a token refresh): the Mac registers itself with the account (UA-633). */
  signedIn?(user: HostUser): void;
  /** The account signed out: its vendor keys leave this Mac (UA-636); what went. */
  signedOut?(user: HostUser): Promise<SignOutEffects>;
  /** The app ended between the removal of the account's data and the sign-out: what else this Mac has of the account goes. */
  finishRemoval?(user: HostUser): Promise<void>;
  /** Our server says the account no longer exists (UA-636), once: its vendor keys leave this Mac, its data stays. */
  accountGone?(user: HostUser): Promise<SignOutEffects>;
  now?: () => number;
  timers?: Timers;
}

/** What a sign-out did on this Mac besides forgetting the account. */
export interface SignOutEffects {
  keysRemoved: number;
}

/** How long before an access token expires it is refreshed. */
export const REFRESH_LEAD_MS = 60_000;
/** Waits between refresh attempts while Auth0 can't be reached. */
export const REFRESH_BACKOFF_MS = [5_000, 15_000, 30_000, 60_000, 120_000, 300_000];

const LOCAL: HostIdentity = { mode: 'local', user: { id: 'local', name: 'This Mac' } };

/**
 * Who the app is (UA-446): nobody yet (`none`), This Mac (`local`), a signed-in account, or that
 * account remembered while Auth0 or the network is away (`cached`). It owns the tokens: the access
 * token in memory with its expiry, the refresh token in the app's secrets; the record on disk
 * holds display fields only.
 */
export class IdentityService {
  private current: HostIdentity = { mode: 'none' };
  /** The page's own token on the live site (UA-446), for the runner alone; who the app is doesn't change. */
  private pageToken: string | null = null;
  private record: IdentityRecord = EMPTY_IDENTITY_RECORD;
  private tokens: TokenSet | null = null;
  private refreshTimer: unknown = null;
  private refreshAttempt = 0;
  private refreshing: Promise<boolean> | null = null;
  private signingIn: Promise<void> | null = null;
  private generation = 0;
  private readonly listeners: ((identity: HostIdentity) => void)[] = [];
  private readonly tokenListeners: (() => void)[] = [];
  private readonly timers: Timers;
  private readonly now: () => number;

  constructor(private readonly deps: IdentityDeps) {
    this.timers = deps.timers ?? { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout) };
    this.now = deps.now ?? Date.now;
  }

  get state(): HostIdentity {
    return this.current;
  }

  /** The account is gone from our server; the Account page offers to remove its data on this Mac. */
  get detached(): boolean {
    return this.record.detached;
  }

  /** The account's data was removed from this Mac: the app is signed out of it, at its next start at the latest, whatever ends it before. */
  leave(account: string): void {
    if (this.record.user?.id !== account) return;
    this.record = { ...this.record, leaving: true };
    this.deps.record.write(this.record);
  }

  get leaving(): boolean {
    return this.record.leaving === true;
  }

  /** Hears every change of who the app is. Returns the unsubscribe. */
  onChange(listener: (identity: HostIdentity) => void): () => void {
    this.listeners.push(listener);
    return () => {
      const at = this.listeners.indexOf(listener);
      if (at >= 0) this.listeners.splice(at, 1);
    };
  }

  /** The signed-in account's ID-token claims (sub, name, email, picture), for the facade's onboard; null without an ID token. */
  claims(): IdClaims | null {
    return this.current.mode === 'signedIn' ? decodeIdToken(this.tokens?.idToken ?? null) : null;
  }

  /** Hears every new access token, for the runner to connect with it. */
  onToken(listener: () => void): void {
    this.tokenListeners.push(listener);
  }

  /** The access token for our API: the page's on the live site, else the account's while signed in with one that hasn't expired; else null. */
  token(): string | null {
    if (this.pageToken !== null) return this.pageToken;
    if (this.current.mode !== 'signedIn' || !this.tokens) return null;
    return this.tokens.expiresAt > this.now() ? this.tokens.accessToken : null;
  }

  /** The access token, refreshed first when it is about to expire; null when there is none to be had now. */
  async accessToken(): Promise<string | null> {
    if (this.pageToken !== null) return this.pageToken;
    if (this.current.mode !== 'signedIn' && this.current.mode !== 'cached') return null;
    if (this.tokens && this.tokens.expiresAt - REFRESH_LEAD_MS > this.now() && this.current.mode === 'signedIn') return this.tokens.accessToken;
    await this.refreshNow();
    return this.token();
  }

  /** Whether the app is signed in to this account at this moment. */
  signedInTo(account: string): boolean {
    return this.current.mode === 'signedIn' && this.current.user.id === account;
  }

  /** Whether this account is the one in use at this moment: signed in to, or remembered while it can't be. */
  inUse(account: string): boolean {
    return (this.current.mode === 'signedIn' || this.current.mode === 'cached') && this.current.user.id === account;
  }

  /** This account's own token, refreshed first when it is about to expire; null unless the app is signed in to it, before and after (the live site's page token is the page's). */
  async accountToken(account: string): Promise<string | null> {
    if (!this.signedInTo(account)) return null;
    const token = await this.accessToken();
    return this.signedInTo(account) && token === this.tokens?.accessToken ? token : null;
  }

  /**
   * At launch: the remembered account signs in again with its refresh token; without one, or when
   * the token is refused, or the account's data was removed (`leaving`), the app is This Mac. With Auth0 away the account is cached.
   */
  async start(): Promise<void> {
    this.record = { ...EMPTY_IDENTITY_RECORD, ...this.deps.record.read() };
    const refreshToken = this.record.user ? await this.deps.secrets.get(APP_SECRET_NAMES.refreshToken) : null;
    if (this.record.user && this.record.leaving) {
      await this.finishLeaving(this.record.user, refreshToken);
      return;
    }
    if (!this.record.user || !refreshToken) {
      if (this.record.user) this.forgetAccount();
      this.set(LOCAL);
      return;
    }
    this.set({ mode: 'cached', user: this.record.user });
    await this.refreshNow();
  }

  /** Signs in through the browser. A second call while one is running joins it. */
  signIn(): Promise<void> {
    if (this.current.mode === 'signedIn') return Promise.resolve();
    if (!this.signingIn) {
      this.signingIn = this.runSignIn().finally(() => {
        this.signingIn = null;
      });
    }
    return this.signingIn;
  }

  /**
   * Signs out: the refresh token is revoked and forgotten, the window is This Mac, and the
   * account's vendor keys leave this Mac (deps.signedOut). The partition's data stays.
   */
  async signOut(): Promise<SignOutEffects> {
    this.generation++;
    this.cancelRefresh();
    this.deps.auth0.cancelSignIn();
    const user = this.record.user;
    const refreshToken = await this.deps.secrets.get(APP_SECRET_NAMES.refreshToken);
    if (refreshToken) {
      try {
        await this.deps.auth0.revoke(refreshToken);
      } catch (error) {
        this.deps.log('sign-out: revoke failed', { error: describeError(error) });
      }
    }
    this.forgetAccount();
    this.set(LOCAL);
    const effects = user && this.deps.signedOut ? await this.deps.signedOut(user) : { keysRemoved: 0 };
    this.deps.log('signed out', { keysRemoved: effects.keysRemoved });
    return effects;
  }

  /** Our API refused this account's token: a new one is asked for, unless the app is on another account by now. */
  async accountTokenRejected(account: string): Promise<void> {
    if (this.signedInTo(account)) await this.tokenRejected(this.token());
  }

  /** Our API refused this token: a new one is asked for, once, if it is still the one held. */
  async tokenRejected(token: string | null): Promise<void> {
    if (this.current.mode !== 'signedIn' || !this.tokens || (token !== null && token !== this.tokens.accessToken)) return;
    this.deps.log('token rejected: refreshing');
    await this.refreshNow();
  }

  /** The server said of this account's good token that the account is gone (saysAccountGone): it was deleted there. Nothing when another one is in use by now. */
  accountGone(account: string): void {
    const user = this.record.user;
    if (this.record.detached || !user || user.id !== account) return;
    this.record = { ...this.record, detached: true };
    this.deps.record.write(this.record);
    this.detach(user);
  }

  /** The account's data on this Mac stays as a detached partition; its keys go, and the page hears of it (deps.accountGone). */
  private detach(user: HostUser): void {
    this.deps.log('account gone from the server');
    void this.deps.accountGone?.(user).catch((error: Error) => this.deps.log('account gone: keys not removed', { error: describeError(error) }));
  }

  /**
   * An unpackaged app under test signs in with a token its stub page sent, as there is no Auth0
   * (end-to-end tests in CI mode). Nothing is kept on disk, and the token is never refreshed. It
   * counts as an interactive sign-in: the device registration hook fires, as after a real one.
   */
  testSignIn(token: string, user: HostUser = { id: 'test', name: 'Test account' }): void {
    this.generation++;
    this.cancelRefresh();
    this.tokens = { accessToken: token, expiresAt: Number.MAX_SAFE_INTEGER, refreshToken: null, idToken: null };
    this.record = { ...EMPTY_IDENTITY_RECORD, user };
    this.set({ mode: 'signedIn', user });
    for (const listener of this.tokenListeners) listener();
    // It stands in for an interactive sign-in, so the Mac registers itself as after one (UA-633).
    this.deps.signedIn?.(user);
  }

  /**
   * On the live site the page signs in itself and the app announces no identity (UA-446): the
   * runner connects with the bearer the page sends our API, as it did before the app owned the
   * sign-in, and lets go of it when the page's session ends. Nothing is kept, nothing refreshed.
   */
  pageSignIn(token: string | null): void {
    this.pageToken = token;
    if (token !== null) for (const listener of this.tokenListeners) listener();
  }

  /** Stops the timers, for quitting. */
  stop(): void {
    this.generation++;
    this.cancelRefresh();
  }

  /** The mark stays while something of the account does, for the start after; nobody is signed in to it either way. */
  private async finishLeaving(user: HostUser, refreshToken: string | null): Promise<void> {
    try {
      await this.deps.finishRemoval?.(user);
      this.forgetAccount();
      this.deps.log('sign-out after a removal finished');
      if (refreshToken) void this.deps.auth0.revoke(refreshToken).catch((error) => this.deps.log('sign-out: revoke failed', { error: describeError(error) }));
    } catch (error) {
      this.deps.log('sign-out after a removal not finished', { error: describeError(error) });
    }
    this.set(LOCAL);
  }

  private async runSignIn(): Promise<void> {
    const generation = ++this.generation;
    const { authorizeUrl, state } = this.deps.auth0.beginSignIn(this.deps.redirectUri);
    let returned: SignInReturn;
    try {
      returned = await this.deps.browser(authorizeUrl, state);
    } catch (error) {
      this.deps.auth0.cancelSignIn();
      throw new SignInFailed((error as Error).message || 'The sign-in did not finish.');
    }
    if (returned.error || !returned.code) {
      this.deps.auth0.cancelSignIn();
      this.deps.log('sign-in refused', { reason: returned.error ?? 'no code' });
      throw new SignInFailed(returned.error_description || returned.error || 'The sign-in did not finish.');
    }
    let tokens: TokenSet;
    try {
      tokens = await this.deps.auth0.exchange(returned.code, returned.state ?? '');
    } catch (error) {
      if (error instanceof SignInRefused) {
        this.deps.log('sign-in refused', { reason: 'state' });
        throw new SignInFailed(error.message);
      }
      this.deps.log('sign-in failed', { reason: error instanceof Auth0Refused ? error.code : 'unreachable' });
      throw new SignInFailed(error instanceof Auth0Unreachable ? "Unbiase AI's sign-in service couldn't be reached." : 'The sign-in was refused.');
    }
    if (generation !== this.generation) return;
    const claims = decodeIdToken(tokens.idToken);
    const answer = await this.callOnboard(tokens.accessToken, claims);
    if (generation !== this.generation) return;
    if (answer.kind === 'refused') {
      this.deps.log('sign-in failed', { reason: `onboard ${answer.status}` });
      throw new SignInFailed('Unbiase AI did not accept the sign-in.');
    }
    const user = this.userOf(claims, answer.kind === 'ok' ? answer.body : null);
    const wasDetached = this.record.detached;
    await this.keep(tokens, user, answer.kind === 'gone');
    if (answer.kind === 'gone' && !wasDetached) this.detach(user);
    this.set(answer.kind === 'unreachable' ? { mode: 'cached', user } : { mode: 'signedIn', user });
    this.deps.log('signed in', { user: user.id, onboard: answer.kind });
    this.scheduleRefresh();
    if (answer.kind !== 'gone') this.deps.signedIn?.(user);
  }

  private async callOnboard(accessToken: string, claims: IdClaims | null): Promise<
    { kind: 'ok'; body: unknown } | { kind: 'gone'; status: number } | { kind: 'refused'; status: number } | { kind: 'unreachable' }
  > {
    try {
      const reply = await this.deps.onboard(accessToken, claims);
      if (reply.status >= 200 && reply.status < 300) return { kind: 'ok', body: reply.body };
      if (saysAccountGone(reply.status, reply.body)) return { kind: 'gone', status: reply.status };
      // A 404 or 410 that doesn't say so is the server's mistake, not a word about the account.
      if (reply.status >= 500 || reply.status === 404 || reply.status === 410) return { kind: 'unreachable' };
      return { kind: 'refused', status: reply.status };
    } catch {
      return { kind: 'unreachable' };
    }
  }

  /** The display fields: our server's account id and name first, the ID token's otherwise. */
  private userOf(claims: IdClaims | null, onboard: unknown): HostUser {
    const body = (onboard && typeof onboard === 'object' ? onboard : {}) as { customerId?: unknown; customerName?: unknown; customerPicture?: unknown };
    const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
    const id = text(body.customerId) ?? claims?.sub ?? this.record.user?.id;
    if (!id) throw new SignInFailed('The sign-in named no account.');
    return {
      id,
      name: text(body.customerName) ?? claims?.name ?? claims?.email ?? this.record.user?.name ?? 'Account',
      ...((claims?.email ?? this.record.user?.email) && { email: claims?.email ?? this.record.user?.email }),
      ...((text(body.customerPicture) ?? claims?.picture ?? this.record.user?.picture) && { picture: text(body.customerPicture) ?? claims?.picture ?? this.record.user?.picture }),
    };
  }

  /** Keeps a token set: the refresh token in the secrets, the display fields on disk, the access token here. */
  private async keep(tokens: TokenSet, user: HostUser, detached: boolean, leaving = false): Promise<void> {
    this.tokens = tokens;
    if (tokens.refreshToken) await this.deps.secrets.set(APP_SECRET_NAMES.refreshToken, tokens.refreshToken);
    this.record = { version: 1, user, detached, signedInAt: this.record.signedInAt ?? new Date(this.now()).toISOString(), ...(leaving && { leaving: true }) };
    this.deps.record.write(this.record);
    for (const listener of this.tokenListeners) listener();
  }

  /** One refresh at a time; a second caller waits for the first. True when a new token is held. */
  private refreshNow(): Promise<boolean> {
    if (!this.refreshing) {
      this.refreshing = this.runRefresh().finally(() => {
        this.refreshing = null;
      });
    }
    return this.refreshing;
  }

  private async runRefresh(): Promise<boolean> {
    const generation = this.generation;
    this.cancelRefresh();
    const user = this.record.user;
    const refreshToken = user ? await this.deps.secrets.get(APP_SECRET_NAMES.refreshToken) : null;
    if (!user || !refreshToken) {
      this.forgetAccount();
      this.set(LOCAL);
      return false;
    }
    try {
      const tokens = await this.deps.auth0.refresh(refreshToken);
      if (generation !== this.generation) return false;
      this.refreshAttempt = 0;
      // The server's id and name, kept from the sign-in, stay; the ID token fills what is missing.
      const claims = decodeIdToken(tokens.idToken);
      const filled = this.userOf(claims, null);
      await this.keep({ ...tokens, refreshToken: tokens.refreshToken ?? refreshToken }, { ...filled, ...user }, this.record.detached, this.leaving);
      this.set({ mode: 'signedIn', user: this.record.user! });
      this.scheduleRefresh();
      return true;
    } catch (error) {
      if (generation !== this.generation) return false;
      if (error instanceof Auth0Refused && error.code === 'invalid_grant') {
        // The refresh token was revoked or expired: the account must sign in again.
        this.deps.log('refresh refused: signed out', { reason: error.code });
        this.forgetAccount();
        this.set(LOCAL);
        return false;
      }
      const reason = error instanceof Auth0Refused ? error.code : 'unreachable';
      const wait = REFRESH_BACKOFF_MS[Math.min(this.refreshAttempt, REFRESH_BACKOFF_MS.length - 1)];
      this.refreshAttempt++;
      this.deps.log('refresh failed: account cached', { reason, retryInMs: wait });
      this.set({ mode: 'cached', user });
      this.refreshTimer = this.timers.setTimeout(() => {
        this.refreshTimer = null;
        if (generation === this.generation) void this.refreshNow();
      }, wait);
      return false;
    }
  }

  private scheduleRefresh(): void {
    this.cancelRefresh();
    if (!this.tokens) return;
    const generation = this.generation;
    const wait = Math.max(this.tokens.expiresAt - REFRESH_LEAD_MS - this.now(), 1_000);
    this.refreshTimer = this.timers.setTimeout(() => {
      this.refreshTimer = null;
      if (generation === this.generation) void this.refreshNow();
    }, wait);
  }

  private cancelRefresh(): void {
    if (this.refreshTimer !== null) this.timers.clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
  }

  private forgetAccount(): void {
    this.tokens = null;
    this.refreshAttempt = 0;
    void this.deps.secrets.delete(APP_SECRET_NAMES.refreshToken);
    this.record = { ...EMPTY_IDENTITY_RECORD };
    this.deps.record.write(this.record);
  }

  private set(identity: HostIdentity): void {
    const changed = JSON.stringify(identity) !== JSON.stringify(this.current);
    this.current = identity;
    if (changed) for (const listener of this.listeners) listener(identity);
  }
}

/** The menu bar's and the app menu's line for who the app is. */
export function identityLabel(identity: HostIdentity): string {
  switch (identity.mode) {
    case 'none':
      return 'Starting…';
    case 'local':
      return 'This Mac';
    case 'signedIn':
      return identity.user.name;
    case 'cached':
      return `${identity.user.name} (offline)`;
  }
}
