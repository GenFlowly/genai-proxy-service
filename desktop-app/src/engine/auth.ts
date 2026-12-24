import crypto from 'crypto';

/**
 * The per-launch token's handshake on both engine sockets (UA-606, I-9 rule 14). Every request, in
 * either direction, carries a fresh nonce and the HMAC-SHA256 of `method \n path \n nonce` under the
 * token; the token itself never travels after the sidecar reads it from stdin. `path` is the
 * request's path as sent, without the query.
 */
export const NONCE_HEADER = 'x-engine-nonce';
export const AUTH_HEADER = 'x-engine-auth';
/** Who the request is for, on every api request Electron sends (identityHeader). */
export const IDENTITY_HEADER = 'x-identity';

/** 32 random bytes, base64: the token one launch of the sidecar is given. */
export const TOKEN_BYTES = 32;
const NONCE = /^[0-9a-f]{32}$/;
const MAC = /^[0-9a-f]{64}$/;

export function newToken(): string {
  return crypto.randomBytes(TOKEN_BYTES).toString('base64');
}

export function newNonce(): string {
  return crypto.randomBytes(16).toString('hex');
}

/** The path a request signs: as sent, the query left off. */
export function signedPath(rawUrl: string): string {
  const at = rawUrl.indexOf('?');
  return at < 0 ? rawUrl : rawUrl.slice(0, at);
}

/** hex(HMAC-SHA256(token, method + "\n" + path + "\n" + nonce)), the token taken as its base64 text's bytes. */
export function mac(token: string, method: string, path: string, nonce: string): string {
  return crypto.createHmac('sha256', token).update(`${method.toUpperCase()}\n${path}\n${nonce}`).digest('hex');
}

/** The two headers a request carries. */
export function authHeaders(token: string, method: string, rawUrl: string, nonce = newNonce()): Record<string, string> {
  return { [NONCE_HEADER]: nonce, [AUTH_HEADER]: mac(token, method, signedPath(rawUrl), nonce) };
}

/**
 * The nonces seen in the last ten minutes, at most 10,000: a request whose nonce is among them is
 * a replay. The oldest go first when either limit is passed.
 */
export class NonceCache {
  private readonly seen = new Map<string, number>();

  constructor(private readonly max = 10_000, private readonly ttlMs = 10 * 60_000, private readonly now: () => number = Date.now) {}

  /** Records the nonce; false when it was already seen (a replay). */
  add(nonce: string): boolean {
    const now = this.now();
    for (const [key, at] of this.seen) {
      if (now - at <= this.ttlMs && this.seen.size < this.max) break;
      this.seen.delete(key);
    }
    if (this.seen.has(nonce)) return false;
    this.seen.set(nonce, now);
    return true;
  }

  get size(): number {
    return this.seen.size;
  }
}

/** Header values as Node gives them: a string, a list or nothing. */
type HeaderValue = string | string[] | undefined;

function one(value: HeaderValue): string {
  return Array.isArray(value) ? (value.length === 1 ? value[0] : '') : (value ?? '');
}

/**
 * Whether a request is the sidecar's (or Electron's): a nonce of the right shape not seen before, and
 * the right MAC, compared in constant time. A replayed nonce fails even with the right MAC. The
 * nonce is recorded only when the MAC holds, so a stranger can't fill the cache.
 */
export function verify(token: string, nonces: NonceCache, method: string, rawUrl: string, headers: Record<string, HeaderValue>): boolean {
  const nonce = one(headers[NONCE_HEADER]);
  const given = one(headers[AUTH_HEADER]);
  if (!NONCE.test(nonce) || !MAC.test(given)) return false;
  const expected = Buffer.from(mac(token, method, signedPath(rawUrl), nonce), 'hex');
  if (!crypto.timingSafeEqual(expected, Buffer.from(given, 'hex'))) return false;
  return nonces.add(nonce);
}
