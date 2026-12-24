import crypto from 'crypto';

/**
 * The per-launch token's handshake on both engine sockets (UA-606, I-9 rule 14), contract v2.
 * Every request, in either direction, carries a fresh nonce, the time, the partition it acts for,
 * and the HMAC-SHA256 under the token of
 * `METHOD \n TARGET \n NONCE \n TIME \n PARTITION`, where TARGET is the path and the query exactly
 * as sent and PARTITION is the header's value, or "" without one. The token itself never travels
 * after the sidecar reads it from stdin.
 */
export const NONCE_HEADER = 'x-engine-nonce';
export const TIME_HEADER = 'x-engine-time';
export const PARTITION_HEADER = 'x-engine-partition';
export const AUTH_HEADER = 'x-engine-auth';
/** Who the request is for, on every api request Electron sends (identityHeader). */
export const IDENTITY_HEADER = 'x-identity';

/** 32 random bytes, base64: the token one launch of the sidecar is given. */
export const TOKEN_BYTES = 32;
/** How far a request's time may be from the receiver's, either way. */
export const MAX_SKEW_SECONDS = 300;
const NONCE = /^[0-9a-f]{32}$/;
const MAC = /^[0-9a-f]{64}$/;
const TIME = /^[0-9]{1,12}$/;
/** Printable ASCII only: a header value with anything else is refused. */
const PRINTABLE = /^[\x20-\x7e]*$/;

export function newToken(): string {
  return crypto.randomBytes(TOKEN_BYTES).toString('base64');
}

export function newNonce(): string {
  return crypto.randomBytes(16).toString('hex');
}

/** hex(HMAC-SHA256(token, METHOD + "\n" + TARGET + "\n" + NONCE + "\n" + TIME + "\n" + PARTITION)), the token taken as its base64 text's bytes. */
export function mac(token: string, method: string, target: string, nonce: string, time: string, partition: string): string {
  return crypto.createHmac('sha256', token).update(`${method.toUpperCase()}\n${target}\n${nonce}\n${time}\n${partition}`).digest('hex');
}

/** The headers a request carries; the partition header only when it acts for one. */
export function authHeaders(token: string, method: string, target: string, partition: string | null = null, now: () => number = Date.now, nonce = newNonce()): Record<string, string> {
  const time = String(Math.floor(now() / 1000));
  return {
    [NONCE_HEADER]: nonce,
    [TIME_HEADER]: time,
    ...(partition !== null && { [PARTITION_HEADER]: partition }),
    [AUTH_HEADER]: mac(token, method, target, nonce, time, partition ?? ''),
  };
}

/**
 * The nonces seen, each kept until its signed time plus MAX_SKEW_SECONDS: past that, its request
 * is refused for its time anyway, so the nonce can go. At most `max`; a store that is full refuses
 * rather than forgetting a nonce that could still be replayed.
 */
export class NonceCache {
  private readonly seen = new Map<string, number>();
  private readonly order: { nonce: string; expires: number }[] = [];
  private head = 0;

  constructor(private readonly max = 200_000, private readonly now: () => number = Date.now) {}

  /** Records the nonce until `signedAt` (unix seconds) + MAX_SKEW_SECONDS; false when it was already seen, or the store is full. */
  add(nonce: string, signedAt: number): boolean {
    this.expire();
    if (this.seen.has(nonce) || this.seen.size >= this.max) return false;
    const expires = (signedAt + MAX_SKEW_SECONDS) * 1000;
    this.seen.set(nonce, expires);
    this.order.push({ nonce, expires });
    // Requests arrive nearly in signed order; one signed earlier than the last is found by the sweep below in time.
    for (let i = this.order.length - 1; i > this.head && this.order[i - 1].expires > this.order[i].expires; i--) {
      [this.order[i - 1], this.order[i]] = [this.order[i], this.order[i - 1]];
    }
    return true;
  }

  get size(): number {
    this.expire();
    return this.seen.size;
  }

  private expire(): void {
    const now = this.now();
    while (this.head < this.order.length && this.order[this.head].expires < now) {
      const { nonce, expires } = this.order[this.head++];
      if (this.seen.get(nonce) === expires) this.seen.delete(nonce);
    }
    if (this.head > 1024 && this.head * 2 > this.order.length) {
      this.order.splice(0, this.head);
      this.head = 0;
    }
  }
}

/** Header values as Node gives them: a string, a list or nothing. */
type HeaderValue = string | string[] | undefined;

function one(value: HeaderValue): string | null {
  if (Array.isArray(value)) return value.length === 1 ? value[0] : null;
  return value ?? null;
}

/** What a check found: the partition the request acts for ("" without the header), or why it was refused. */
export type Verified = { ok: true; partition: string | null } | { ok: false; reason: 'malformed' | 'mac' | 'time' | 'replay' };

/**
 * Whether a request is the sidecar's (or Electron's): well-formed printable headers, a time within
 * MAX_SKEW_SECONDS of ours, the right MAC compared in constant time, and a nonce not seen in the
 * window, with room to keep it. The nonce is recorded only when everything else holds, so a
 * stranger can't fill the store.
 */
export function verify(token: string, nonces: NonceCache, method: string, target: string, headers: Record<string, HeaderValue>, now: () => number = Date.now): Verified {
  const nonce = one(headers[NONCE_HEADER]);
  const time = one(headers[TIME_HEADER]);
  const given = one(headers[AUTH_HEADER]);
  const partitionValue = headers[PARTITION_HEADER];
  const partition = partitionValue === undefined ? null : one(partitionValue);
  if (!nonce || !time || !given || !NONCE.test(nonce) || !TIME.test(time) || !MAC.test(given)) return { ok: false, reason: 'malformed' };
  if (partitionValue !== undefined && (partition === null || !PRINTABLE.test(partition))) return { ok: false, reason: 'malformed' };
  if (!PRINTABLE.test(target)) return { ok: false, reason: 'malformed' };
  if (Math.abs(Math.floor(now() / 1000) - Number(time)) > MAX_SKEW_SECONDS) return { ok: false, reason: 'time' };
  const expected = Buffer.from(mac(token, method, target, nonce, time, partition ?? ''), 'hex');
  if (!crypto.timingSafeEqual(expected, Buffer.from(given, 'hex'))) return { ok: false, reason: 'mac' };
  if (!nonces.add(nonce, Number(time))) return { ok: false, reason: 'replay' };
  return { ok: true, partition };
}
