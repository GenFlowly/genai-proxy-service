import fs from 'fs';
import os from 'os';
import path from 'path';
import type { HostIdentity } from '../facade/types';
import { JsonFile } from '../runner/jsonFile';
import { Auth0Refused, Auth0Unreachable, SignInRefused, TokenSet } from './auth0';
import { idToken } from '../../test/idToken';
import { APP_SECRET_NAMES, MemoryAppSecrets } from './appSecrets';
import { EMPTY_IDENTITY_RECORD, IdentityDeps, IdentityRecord, IdentityService, identityLabel, REFRESH_BACKOFF_MS, REFRESH_LEAD_MS, SignInFailed } from './identity';

const REDIRECT = 'http://127.0.0.1:47103/callback';
const NOW = 1_700_000_000_000;
const CLAIMS = { sub: 'auth0|u1', name: 'Neel', email: 'n@example.com', picture: 'https://img.example/n.png' };
// Token-shaped values are put together at run time, so none sits in the source.
const rt = (n: number) => ['rt', 'secret', String(n)].join('_');
const at = (n: number) => ['at', 'secret', String(n)].join('_');

function tokens(n: number, options: { refresh?: boolean; claims?: Record<string, unknown> | null; expiresIn?: number } = {}): TokenSet {
  return {
    accessToken: at(n),
    expiresAt: NOW + (options.expiresIn ?? 3_600_000),
    refreshToken: options.refresh === false ? null : rt(n),
    idToken: options.claims === null ? null : idToken(options.claims ?? CLAIMS),
  };
}

function setup(options: { record?: Partial<IdentityRecord>; refreshToken?: string } = {}) {
  const signedIn = jest.fn();
  const signedOut = jest.fn(async () => ({ keysRemoved: 2 }));
  const accountGone = jest.fn(async () => ({ keysRemoved: 3 }));
  const finishRemoval = jest.fn(async () => undefined);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-'));
  const file = new JsonFile<IdentityRecord>(path.join(dir, 'identity.json'), () => EMPTY_IDENTITY_RECORD);
  if (options.record) file.write({ ...EMPTY_IDENTITY_RECORD, ...options.record });
  const secrets = new MemoryAppSecrets();
  if (options.refreshToken) secrets.values.set(APP_SECRET_NAMES.refreshToken, options.refreshToken);
  let issued = 0;
  const auth0 = {
    beginSignIn: jest.fn(() => ({ authorizeUrl: 'https://auth.example.com/authorize?state=st', state: 'st' })),
    exchange: jest.fn(async (): Promise<TokenSet> => tokens(++issued)),
    refresh: jest.fn(async (): Promise<TokenSet> => tokens(++issued)),
    revoke: jest.fn(async () => undefined),
    cancelSignIn: jest.fn(),
  };
  const browser = jest.fn(async () => ({ code: 'the-code', state: 'st' }));
  const onboard = jest.fn(async (): Promise<{ status: number; body: unknown }> => ({ status: 200, body: { customerId: 'cus_1', customerName: 'Neel K' } }));
  const log = jest.fn();
  const deps: IdentityDeps = { auth0, secrets, record: file, redirectUri: REDIRECT, browser, onboard, log, signedIn, signedOut, accountGone, finishRemoval, now: () => NOW };
  const service = new IdentityService(deps);
  const states: HostIdentity['mode'][] = [];
  service.onChange((identity) => states.push(identity.mode));
  const tokenEvents = jest.fn();
  service.onToken(tokenEvents);
  return {
    service, deps, auth0, browser, onboard, log, secrets, file, states, tokenEvents, dir, signedIn, signedOut, accountGone, finishRemoval,
    recordText: () => fs.readFileSync(path.join(dir, 'identity.json'), 'utf8'),
    cleanup: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

describe('IdentityService', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('is nobody until started, then This Mac on a first launch', async () => {
    const t = setup();
    try {
      expect(t.service.state).toEqual({ mode: 'none' });
      await t.service.start();
      expect(t.service.state).toEqual({ mode: 'local', user: { id: 'local', name: 'This Mac' } });
      expect(t.states).toEqual(['local']);
      expect(t.service.token()).toBeNull();
      expect(await t.service.accessToken()).toBeNull();
    } finally {
      t.cleanup();
    }
  });

  it('signs in: the browser, the exchange, /onboard, then the account with the server’s id and name', async () => {
    const t = setup();
    try {
      await t.service.start();
      await t.service.signIn();
      expect(t.auth0.beginSignIn).toHaveBeenCalledWith(REDIRECT);
      expect(t.browser).toHaveBeenCalledWith('https://auth.example.com/authorize?state=st', 'st');
      expect(t.auth0.exchange).toHaveBeenCalledWith('the-code', 'st');
      expect(t.onboard).toHaveBeenCalledWith(at(1), CLAIMS);
      expect(t.service.state).toEqual({ mode: 'signedIn', user: { id: 'cus_1', name: 'Neel K', email: 'n@example.com', picture: 'https://img.example/n.png' } });
      expect(t.states).toEqual(['local', 'signedIn']);
      expect(t.service.token()).toBe(at(1));
      expect(t.tokenEvents).toHaveBeenCalledTimes(1);
    } finally {
      t.cleanup();
    }
  });

  it('keeps the refresh token in the secrets and the display fields on disk, never a token', async () => {
    const t = setup();
    try {
      await t.service.start();
      await t.service.signIn();
      expect(t.secrets.values.get(APP_SECRET_NAMES.refreshToken)).toBe(rt(1));
      const record = JSON.parse(t.recordText()) as IdentityRecord;
      expect(record).toEqual({ version: 1, user: { id: 'cus_1', name: 'Neel K', email: 'n@example.com', picture: 'https://img.example/n.png' }, detached: false, signedInAt: new Date(NOW).toISOString() });
      expect(t.recordText()).not.toMatch(/secret|at_|rt_/);
      expect(JSON.stringify(t.log.mock.calls)).not.toMatch(/at_secret|rt_secret/);
    } finally {
      t.cleanup();
    }
  });

  it("a sign-out the app's end cut off after a removal ends at the next start, never signed in to the account (UA-833)", async () => {
    const before = setup({ record: { user: { id: 'cus_1', name: 'Neel K' } }, refreshToken: 'rt_kept' });
    try {
      await before.service.start();
      expect([before.service.state.mode, before.service.leaving]).toEqual(['signedIn', false]);
      before.service.leave('cus_2');
      expect(before.service.leaving).toBe(false);
      before.service.leave('cus_1');
      // A new token meanwhile keeps the mark.
      await before.service.tokenRejected(before.service.token());
      expect((JSON.parse(before.recordText()) as IdentityRecord).leaving).toBe(true);
      expect(before.finishRemoval).not.toHaveBeenCalled();
    } finally {
      before.service.stop();
      before.cleanup();
    }

    const t = setup({ record: JSON.parse(JSON.stringify({ user: { id: 'cus_1', name: 'Neel K' }, leaving: true })), refreshToken: 'rt_kept' });
    try {
      t.finishRemoval.mockRejectedValueOnce(new Error('locked'));
      await t.service.start();
      expect([t.states, t.service.token(), (JSON.parse(t.recordText()) as IdentityRecord).leaving]).toEqual([['local'], null, true]);
      const again = new IdentityService(t.deps);
      const states: string[] = [];
      again.onChange((who) => states.push(who.mode));
      t.auth0.revoke.mockRejectedValueOnce(new Error('offline'));
      await again.start();
      expect(states).toEqual(['local']);
      expect(t.finishRemoval).toHaveBeenLastCalledWith({ id: 'cus_1', name: 'Neel K' });
      expect([t.auth0.refresh.mock.calls.length, t.auth0.revoke.mock.calls, t.secrets.values.size]).toEqual([0, [['rt_kept']], 0]);
      expect(JSON.parse(t.recordText())).toEqual(EMPTY_IDENTITY_RECORD);
      await again.signIn();
      expect([again.state.mode, again.leaving]).toEqual(['signedIn', false]);
      again.stop();
    } finally {
      t.cleanup();
    }
  });

  it('a second sign-in while one waits joins it; a signed-in app signs in no further', async () => {
    const t = setup();
    try {
      await t.service.start();
      const [first, second] = [t.service.signIn(), t.service.signIn()];
      await Promise.all([first, second]);
      expect(t.browser).toHaveBeenCalledTimes(1);
      await t.service.signIn();
      expect(t.browser).toHaveBeenCalledTimes(1);
    } finally {
      t.cleanup();
    }
  });

  it("a sign-in the browser refused, or whose state isn't ours, fails and leaves This Mac", async () => {
    const t = setup();
    try {
      await t.service.start();
      t.browser.mockResolvedValueOnce({ error: 'access_denied', error_description: 'You said no.' } as never);
      await expect(t.service.signIn()).rejects.toThrow(new SignInFailed('You said no.'));
      expect(t.auth0.cancelSignIn).toHaveBeenCalledTimes(1);
      t.auth0.exchange.mockRejectedValueOnce(new SignInRefused('This sign-in was not started by this app.'));
      await expect(t.service.signIn()).rejects.toThrow(SignInFailed);
      t.auth0.exchange.mockRejectedValueOnce(new Auth0Unreachable('no connection'));
      await expect(t.service.signIn()).rejects.toThrow(/couldn't be reached/);
      t.browser.mockRejectedValueOnce(new Error('The sign-in was cancelled.'));
      await expect(t.service.signIn()).rejects.toThrow('The sign-in was cancelled.');
      expect(t.service.state.mode).toBe('local');
      expect(t.secrets.values.size).toBe(0);
      expect(t.states).toEqual(['local']);
    } finally {
      t.cleanup();
    }
  });

  it.each([404, 410])('a %i of /onboard that does not say that the account is gone deletes nothing: the account waits, as with no server (UA-663)', async (status) => {
    const t = setup();
    try {
      await t.service.start();
      t.onboard.mockResolvedValueOnce({ status, body: { code: 'NOT_FOUND' } });
      await t.service.signIn();
      expect([t.service.state.mode, t.service.detached, t.accountGone.mock.calls.length]).toEqual(['cached', false, 0]);
    } finally {
      t.cleanup();
    }
  });

  it("/onboard refusing the token (401) fails the sign-in; the server's word that the account is gone marks it detached", async () => {
    const t = setup();
    try {
      await t.service.start();
      t.onboard.mockResolvedValueOnce({ status: 401, body: null });
      await expect(t.service.signIn()).rejects.toThrow(SignInFailed);
      expect(t.service.state.mode).toBe('local');
      expect(t.service.detached).toBe(false);
      t.onboard.mockResolvedValueOnce({ status: 404, body: { code: 'ACCOUNT_PROFILE_NOT_FOUND' } });
      await t.service.signIn();
      expect(t.service.state).toEqual({ mode: 'signedIn', user: { id: 'auth0|u1', name: 'Neel', email: 'n@example.com', picture: 'https://img.example/n.png' } });
      expect(t.service.detached).toBe(true);
      expect((JSON.parse(t.recordText()) as IdentityRecord).detached).toBe(true);
      // Gone at sign-in counts once too: a later 404 from a route adds nothing.
      expect(t.accountGone).toHaveBeenCalledTimes(1);
      t.service.accountGone('auth0|u1');
      expect(t.accountGone).toHaveBeenCalledTimes(1);
    } finally {
      t.cleanup();
    }
  });

  it('/onboard out of reach after a good exchange leaves the account cached, to be signed in at the next refresh', async () => {
    const t = setup();
    try {
      await t.service.start();
      t.onboard.mockRejectedValueOnce(new Error('ECONNREFUSED'));
      await t.service.signIn();
      expect(t.service.state).toEqual({ mode: 'cached', user: { id: 'auth0|u1', name: 'Neel', email: 'n@example.com', picture: 'https://img.example/n.png' } });
      expect(t.service.token()).toBeNull();
      await jest.advanceTimersByTimeAsync(3_600_000 - REFRESH_LEAD_MS);
      expect(t.service.state.mode).toBe('signedIn');
      expect(t.service.detached).toBe(false);
    } finally {
      t.cleanup();
    }
  });

  it('refreshes before the token expires, keeps the rotated refresh token, and tells the runner', async () => {
    const t = setup();
    try {
      await t.service.start();
      await t.service.signIn();
      await jest.advanceTimersByTimeAsync(3_600_000 - REFRESH_LEAD_MS - 1);
      expect(t.auth0.refresh).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(t.auth0.refresh).toHaveBeenCalledWith(rt(1));
      expect(t.service.token()).toBe(at(2));
      expect(t.secrets.values.get(APP_SECRET_NAMES.refreshToken)).toBe(rt(2));
      expect(t.tokenEvents).toHaveBeenCalledTimes(2);
      expect(t.states).toEqual(['local', 'signedIn']);
    } finally {
      t.cleanup();
    }
  });

  it('keeps the old refresh token when the refresh brings none', async () => {
    const t = setup();
    try {
      await t.service.start();
      await t.service.signIn();
      t.auth0.refresh.mockResolvedValueOnce(tokens(7, { refresh: false }));
      await jest.advanceTimersByTimeAsync(3_600_000);
      expect(t.service.token()).toBe(at(7));
      expect(t.secrets.values.get(APP_SECRET_NAMES.refreshToken)).toBe(rt(1));
    } finally {
      t.cleanup();
    }
  });

  it('goes cached when Auth0 is away, retries with backoff, and is signed in again on the next good token', async () => {
    const t = setup();
    try {
      await t.service.start();
      await t.service.signIn();
      t.auth0.refresh.mockRejectedValueOnce(new Auth0Unreachable('no connection')).mockRejectedValueOnce(new Auth0Refused('server_error', 500));
      await jest.advanceTimersByTimeAsync(3_600_000 - REFRESH_LEAD_MS);
      expect(t.service.state).toEqual({ mode: 'cached', user: expect.objectContaining({ id: 'cus_1' }) });
      expect(t.service.token()).toBeNull();
      await jest.advanceTimersByTimeAsync(REFRESH_BACKOFF_MS[0]);
      expect(t.auth0.refresh).toHaveBeenCalledTimes(2);
      expect(t.service.state.mode).toBe('cached');
      await jest.advanceTimersByTimeAsync(REFRESH_BACKOFF_MS[1]);
      expect(t.auth0.refresh).toHaveBeenCalledTimes(3);
      expect(t.service.state.mode).toBe('signedIn');
      expect(t.service.token()).toBe(at(2));
      expect(t.states).toEqual(['local', 'signedIn', 'cached', 'signedIn']);
      expect(t.secrets.values.get(APP_SECRET_NAMES.refreshToken)).toBe(rt(2));
    } finally {
      t.cleanup();
    }
  });

  it('an invalid_grant signs out: the account is forgotten, the window is This Mac', async () => {
    const t = setup();
    try {
      await t.service.start();
      await t.service.signIn();
      t.auth0.refresh.mockRejectedValueOnce(new Auth0Refused('invalid_grant', 403, 'Unknown or invalid refresh token.'));
      await jest.advanceTimersByTimeAsync(3_600_000);
      expect(t.service.state.mode).toBe('local');
      expect(t.secrets.values.size).toBe(0);
      expect(JSON.parse(t.recordText())).toEqual(EMPTY_IDENTITY_RECORD);
      expect(t.auth0.revoke).not.toHaveBeenCalled();
      expect(t.states).toEqual(['local', 'signedIn', 'local']);
    } finally {
      t.cleanup();
    }
  });

  it('at launch, a remembered account signs in again with its refresh token', async () => {
    const t = setup({ record: { user: { id: 'cus_1', name: 'Neel K' }, signedInAt: '2026-01-01T00:00:00.000Z' }, refreshToken: rt(0) });
    try {
      await t.service.start();
      expect(t.auth0.refresh).toHaveBeenCalledWith(rt(0));
      expect(t.service.state).toEqual({ mode: 'signedIn', user: { id: 'cus_1', name: 'Neel K', email: 'n@example.com', picture: 'https://img.example/n.png' } });
      expect(t.states).toEqual(['cached', 'signedIn']);
      expect((JSON.parse(t.recordText()) as IdentityRecord).signedInAt).toBe('2026-01-01T00:00:00.000Z');
    } finally {
      t.cleanup();
    }
  });

  it('at launch with Auth0 away, the remembered account is cached; with no refresh token, This Mac', async () => {
    const away = setup({ record: { user: { id: 'cus_1', name: 'Neel K' } }, refreshToken: rt(0) });
    try {
      away.auth0.refresh.mockRejectedValueOnce(new Auth0Unreachable('no connection'));
      await away.service.start();
      expect(away.service.state).toEqual({ mode: 'cached', user: { id: 'cus_1', name: 'Neel K' } });
    } finally {
      away.cleanup();
    }
    const bare = setup({ record: { user: { id: 'cus_1', name: 'Neel K' } } });
    try {
      await bare.service.start();
      expect(bare.service.state.mode).toBe('local');
      expect(JSON.parse(bare.recordText())).toEqual(EMPTY_IDENTITY_RECORD);
    } finally {
      bare.cleanup();
    }
  });

  it('tells of an interactive sign-in, for the Mac to register itself, and never of a refresh (UA-633)', async () => {
    const t = setup();
    try {
      await t.service.start();
      expect(t.signedIn).not.toHaveBeenCalled();
      await t.service.signIn();
      expect(t.signedIn).toHaveBeenCalledTimes(1);
      expect(t.signedIn).toHaveBeenCalledWith(expect.objectContaining({ id: 'cus_1', name: 'Neel K' }));
      await jest.advanceTimersByTimeAsync(3_600_000);
      expect(t.auth0.refresh).toHaveBeenCalled();
      expect(t.signedIn).toHaveBeenCalledTimes(1);
    } finally {
      t.cleanup();
    }
  });

  it('a remembered account signing in again at launch is a refresh, so the Mac does not register (UA-633)', async () => {
    const t = setup({ record: { user: { id: 'cus_1', name: 'Neel K' } }, refreshToken: rt(0) });
    try {
      await t.service.start();
      expect(t.service.state.mode).toBe('signedIn');
      expect(t.signedIn).not.toHaveBeenCalled();
    } finally {
      t.cleanup();
    }
  });

  it('signs out: revokes the refresh token, forgets it and the record, and is This Mac', async () => {
    const t = setup();
    try {
      await t.service.start();
      await t.service.signIn();
      expect(await t.service.signOut()).toEqual({ keysRemoved: 2 });
      expect(t.signedOut).toHaveBeenCalledWith(expect.objectContaining({ id: 'cus_1' }));
      expect(t.service.state.mode).toBe('local');
      expect(t.auth0.revoke).toHaveBeenCalledWith(rt(1));
      expect(t.secrets.values.size).toBe(0);
      expect(JSON.parse(t.recordText())).toEqual(EMPTY_IDENTITY_RECORD);
      expect(t.service.state.mode).toBe('local');
      expect(t.service.token()).toBeNull();
      await jest.advanceTimersByTimeAsync(4_000_000);
      expect(t.auth0.refresh).not.toHaveBeenCalled();
      expect(t.states).toEqual(['local', 'signedIn', 'local']);
    } finally {
      t.cleanup();
    }
  });

  it('signs out a cached account too, even when the revoke fails', async () => {
    const t = setup({ record: { user: { id: 'cus_1', name: 'Neel K' } }, refreshToken: rt(0) });
    try {
      t.auth0.refresh.mockRejectedValue(new Auth0Unreachable('no connection'));
      t.auth0.revoke.mockRejectedValueOnce(new Auth0Unreachable('no connection'));
      await t.service.start();
      expect(t.service.state.mode).toBe('cached');
      await t.service.signOut();
      expect(t.service.state.mode).toBe('local');
      expect(t.secrets.values.size).toBe(0);
      expect(t.log).toHaveBeenCalledWith('sign-out: revoke failed', { error: expect.stringMatching(/^Error at (?!.*no connection)/) });
    } finally {
      t.cleanup();
    }
  });

  it('a token our API rejected is refreshed once, if it is still the one held', async () => {
    const t = setup();
    try {
      await t.service.start();
      await t.service.signIn();
      await t.service.tokenRejected('some other token');
      expect(t.auth0.refresh).not.toHaveBeenCalled();
      await t.service.tokenRejected(at(1));
      expect(t.auth0.refresh).toHaveBeenCalledTimes(1);
      expect(t.service.token()).toBe(at(2));
      await t.service.signOut();
      await t.service.tokenRejected(at(2));
      expect(t.auth0.refresh).toHaveBeenCalledTimes(1);
    } finally {
      t.cleanup();
    }
  });

  it('accountToken gives the account\'s token while signed in to it, refreshed first when about to expire; none as This Mac, cached, or for another account', async () => {
    const t = setup();
    try {
      await t.service.start();
      expect(await t.service.accountToken('cus_1')).toBeNull();
      await t.service.signIn();
      expect(await t.service.accountToken('cus_1')).toBe(at(1));
      expect(await t.service.accountToken('cus_2')).toBeNull();
      await jest.advanceTimersByTimeAsync(3_600_000 - REFRESH_LEAD_MS - 1_000);
      t.auth0.refresh.mockRejectedValueOnce(new Auth0Unreachable('no connection'));
      await jest.advanceTimersByTimeAsync(1_000);
      expect(t.service.state.mode).toBe('cached');
      expect(await t.service.accountToken('cus_1')).toBeNull();
      expect(t.auth0.refresh).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(REFRESH_BACKOFF_MS[0]);
      expect(t.service.state.mode).toBe('signedIn');
      expect(await t.service.accountToken('cus_1')).toBe(at(2));
    } finally {
      t.cleanup();
    }
  });

  it('accountToken gives none when another account signed in while the token was refreshed', async () => {
    const t = setup();
    try {
      await t.service.start();
      await t.service.signIn();
      const asked = t.service.accountToken('cus_1');
      t.service.testSignIn(at(9), { id: 'cus_2', name: 'Other' });
      expect(await asked).toBeNull();
      expect(await t.service.accountToken('cus_2')).toBe(at(9));
    } finally {
      t.cleanup();
    }
  });

  it('says who is signed in and in use at this moment, and asks for a new token only for that account', async () => {
    const t = setup();
    const said = (account: string) => [t.service.signedInTo(account), t.service.inUse(account)];
    try {
      await t.service.start();
      expect([said('cus_1'), said('local')]).toEqual([[false, false], [false, false]]);
      await t.service.signIn();
      expect([said('cus_1'), said('cus_2')]).toEqual([[true, true], [false, false]]);
      await t.service.accountTokenRejected('cus_2');
      expect(t.auth0.refresh).not.toHaveBeenCalled();
      t.auth0.refresh.mockRejectedValueOnce(new Auth0Unreachable('no connection'));
      await t.service.accountTokenRejected('cus_1');
      expect(t.auth0.refresh).toHaveBeenCalledTimes(1);
      expect([t.service.state.mode, said('cus_1')]).toEqual(['cached', [false, true]]);
      await t.service.signOut();
      expect(said('cus_1')).toEqual([false, false]);
    } finally {
      t.cleanup();
    }
  });

  it('accessToken refreshes a token about to expire, and gives none while cached', async () => {
    const t = setup();
    try {
      await t.service.start();
      await t.service.signIn();
      expect(await t.service.accessToken()).toBe(at(1));
      await jest.advanceTimersByTimeAsync(3_600_000 - REFRESH_LEAD_MS - 1_000);
      t.auth0.refresh.mockRejectedValueOnce(new Auth0Unreachable('no connection'));
      await jest.advanceTimersByTimeAsync(1_000);
      expect(t.service.state.mode).toBe('cached');
      t.auth0.refresh.mockRejectedValueOnce(new Auth0Unreachable('no connection'));
      expect(await t.service.accessToken()).toBeNull();
      expect(await t.service.accessToken()).toBe(at(2));
      expect(t.service.state.mode).toBe('signedIn');
    } finally {
      t.cleanup();
    }
  });

  it('marks the account gone once, and a test sign-in keeps nothing on disk', async () => {
    const t = setup();
    try {
      await t.service.start();
      t.service.accountGone('cus_1');
      expect(t.service.detached).toBe(false);
      expect(t.accountGone).not.toHaveBeenCalled();
      await t.service.signIn();
      // The answer to a call of the account before says nothing about this one (UA-846).
      t.service.accountGone('cus_0');
      expect(t.service.detached).toBe(false);
      t.service.accountGone('cus_1');
      t.service.accountGone('cus_1');
      expect(t.service.detached).toBe(true);
      expect(t.log.mock.calls.filter(([event]) => event === 'account gone from the server')).toHaveLength(1);
      // The account's keys leave once (UA-636); who was signed in stays on disk, so its data is a detached partition, not gone.
      expect(t.accountGone).toHaveBeenCalledTimes(1);
      expect(t.accountGone).toHaveBeenCalledWith(expect.objectContaining({ id: 'cus_1', name: 'Neel K' }));
      expect((JSON.parse(t.recordText()) as IdentityRecord).user).toEqual(expect.objectContaining({ id: 'cus_1' }));
      expect(t.service.state.mode).toBe('signedIn');
      await t.service.signOut();
      t.signedIn.mockClear();
      t.service.testSignIn(at(9));
      expect(t.service.state).toEqual({ mode: 'signedIn', user: { id: 'test', name: 'Test account' } });
      // The test sign-in stands in for an interactive one: the Mac registers itself as after one (UA-633).
      expect(t.signedIn).toHaveBeenCalledWith({ id: 'test', name: 'Test account' });
      expect(t.service.token()).toBe(at(9));
      expect(JSON.parse(t.recordText())).toEqual(EMPTY_IDENTITY_RECORD);
      expect(t.secrets.values.size).toBe(0);
    } finally {
      t.cleanup();
    }
  });

  it("on the live site takes the page's token for the runner and nothing else: who the app is stays as it was (UA-446)", async () => {
    const t = setup();
    try {
      const tokens: string[] = [];
      t.service.onToken(() => tokens.push(t.service.token() ?? ''));
      expect(t.service.state).toEqual({ mode: 'none' });
      t.service.pageSignIn(at(3));
      expect(t.service.state).toEqual({ mode: 'none' });
      expect(t.service.token()).toBe(at(3));
      expect(await t.service.accessToken()).toBe(at(3));
      expect(tokens).toEqual([at(3)]);
      t.service.pageSignIn(null);
      expect(t.service.token()).toBeNull();
      expect(await t.service.accessToken()).toBeNull();
      expect(tokens).toEqual([at(3)]);
      // Nothing of the page's session reaches the disk: no record, no secret.
      expect(fs.existsSync(path.join(t.dir, 'identity.json'))).toBe(false);
      expect(t.secrets.values.size).toBe(0);
    } finally {
      t.cleanup();
    }
  });

  it('has a line for the menus', () => {
    expect(identityLabel({ mode: 'none' })).toBe('Starting…');
    expect(identityLabel({ mode: 'local', user: { id: 'local', name: 'This Mac' } })).toBe('This Mac');
    expect(identityLabel({ mode: 'signedIn', user: { id: 'c', name: 'Neel' } })).toBe('Neel');
    expect(identityLabel({ mode: 'cached', user: { id: 'c', name: 'Neel' } })).toBe('Neel (offline)');
  });
});
