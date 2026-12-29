import { randomUUID } from 'crypto';
import http from 'http';
import https from 'https';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import type { ReadableStream } from 'stream/web';
import { olderThan } from '../adapters/models';
import { LOCAL_PARTITION } from '../facade/types';
import { onAttachmentOrigin } from '../main/appScheme';
import type { LogFields } from '../runner/log';
import { MAX_PUSH_BYTES } from '../sync/syncClient';
import { CLOUD_CODES } from './contract';

/** One call the sidecar may make to our API: the method and the exact path. */
export interface CloudRoute {
  method: 'GET' | 'POST';
  path: string;
}

/** The answer of this one names addresses in the bucket: they stay here (CloudGateway.keepAddresses). */
const FILES_ROUTE = '/api/v1/sync/blobs';
/** Answers without an account: whether our API can be reached at all. */
const HEALTH_ROUTE = '/health';

/** Every call the sidecar may make to our API: the sync's and the account's keys for this Mac. genai-engine's cloud_routes.json is the same list. */
export function cloudRoutes(runnerId: string): CloudRoute[] {
  return [
    { method: 'GET', path: HEALTH_ROUTE },
    { method: 'GET', path: '/api/v1/sync/build' },
    { method: 'POST', path: '/api/v1/sync/build' },
    { method: 'POST', path: FILES_ROUTE },
    { method: 'GET', path: '/api/v1/sync/embedding-model' },
    { method: 'GET', path: `/api/v1/devices/${runnerId}/keys` },
  ];
}

/**
 * The last engine that may push the vectors it made: what the app was released with. A later one's vectors stay on the
 * Mac, so its calls to these routes are refused.
 */
export const LAST_ENGINE_THAT_PUSHES_VECTORS = '0.1.1';
const VECTOR_ROUTES: CloudRoute[] = [
  { method: 'POST', path: '/api/v1/sync/vectors' },
  { method: 'POST', path: '/api/v1/sync/vectors/delete' },
];

/** The most bytes one file may have, either way: the sidecar's own cap (ENGINE_SYNC_BLOB_MAX_BYTES). */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** File names given out and not used yet; past it the oldest go. */
const MAX_FILES = 1_000;
/** How long our API may stand still in a call. A page that arrives slowly is waited for, up to CALL_TOTAL_MS. */
const CALL_IDLE_MS = 60_000;
/** The longest one call may take: below the sidecar's own limit (hosts/mac/sync/wire.py TIMEOUT_S), so the app is the one that ends it. */
export const CALL_TOTAL_MS = 15 * 60_000;
/** The slowest line a push is waited for: how much of it is on its way can't be seen, so its size counts. */
const PUSH_BYTES_PER_MS = 8;
const HEALTH_TIMEOUT_MS = 10_000;
/** How long a file's transfer may stand still. */
const FILE_IDLE_MS = 120_000;
const FILE_PATH = '/file';
const MEDIA_TYPE = /^[\w.+-]+\/[\w.+-]+$/;

export interface CloudGatewayOptions {
  apiOrigin: string;
  /** This Mac's runner id: the only device whose keys the sidecar may ask for. */
  runnerId: string;
  /** The engine the app is paired with (resources/engine/engine.json). */
  engineVersion: string;
  /** The desktop marker, which the cloud's update gate reads (main/userAgent.ts). */
  userAgent: string;
  /** The access token of the partition while the app is signed in to that account, fresh; null otherwise. */
  token(partition: string): Promise<string | null>;
  /** Whether the app is signed in to the partition's account at this moment. */
  signedIn(partition: string): boolean;
  /** Our API refused this token. */
  tokenRejected(token: string): Promise<void> | void;
  /** Our API answered the sidecar's probe: an account that waits to sign in again can. */
  reachable?(): void;
  /** Electron's network stack, none of whose answers is kept in the cache (main/netCache.ts). */
  fetch(url: string, init: { method: string; headers: Record<string, string>; body?: string; signal: AbortSignal; redirect: 'manual' }): Promise<Response>;
  /** Our bucket's origins, those the page may send an attachment to (readAttachmentOrigins). */
  fileOrigins: readonly string[];
  log(event: string, fields?: LogFields): void;
  /** Files over http on 127.0.0.1 (unpackaged tests); a release takes https only. */
  allowLoopbackHttp?: boolean;
  callIdleMs?: number;
  callTotalMs?: number;
  fileIdleMs?: number;
}

/** Where a file goes to or comes from, kept here under the name the sidecar gets. */
interface FileTarget {
  url: URL;
  method: 'PUT' | 'GET';
  partition: string;
}

/** The body as text, or null when it is over the limit; read to its end either way, so whoever sends it hears the answer. */
async function readUpTo(req: http.IncomingMessage, limit: number): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size <= limit) chunks.push(chunk);
    else chunks.length = 0;
  }
  return size <= limit ? Buffer.concat(chunks).toString('utf8') : null;
}

/** How far our API's clock is ahead of this Mac's, for the sidecar (hosts/mac/clock.py), which stamps rows in the cloud's time. */
export const AHEAD_HEADER = 'x-cloud-ahead-ms';
/** An answer that took longer says too little: by half of that the difference may be wrong. */
const MAX_CLOCK_TRIP_MS = 5_000;

/** The difference by an answer's date, which is in whole seconds and from between `sent` and `now`; null where it can't be told. */
export function aheadBy(date: string | null, sent: number, now: number): number | null {
  const at = Date.parse(date ?? '');
  const took = now - sent;
  return Number.isNaN(at) || took < 0 || took > MAX_CLOCK_TRIP_MS ? null : Math.round(at + 500 - (sent + now) / 2);
}

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/** Ends what stands still: its signal aborts once `ms` went by without a `moved`. */
class IdleLimit {
  private readonly controller = new AbortController();
  private timer: NodeJS.Timeout | undefined;
  readonly signal = this.controller.signal;

  constructor(private readonly ms: number, firstMs = ms) {
    this.start(firstMs);
  }

  moved(): void {
    this.start(this.ms);
  }

  stop(): void {
    clearTimeout(this.timer);
  }

  private start(ms: number): void {
    this.stop();
    this.timer = setTimeout(() => this.controller.abort(), ms);
  }
}

/** The answer's bytes, each telling the limit that it moves. */
async function* moving(body: ReadableStream<Uint8Array>, idle: IdleLimit): AsyncGenerator<Uint8Array> {
  for await (const chunk of body) {
    idle.moved();
    yield chunk;
  }
}

/** Passes bytes on and fails once more than `limit` came. */
function counted(limit: number, onBytes: (size: number) => void): Transform {
  let size = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      onBytes(size);
      done(size > limit ? new Error('too large') : null, chunk);
    },
  });
}

/**
 * The sidecar's way to the cloud (UA-829): its sandbox lets it reach the host socket alone, so its
 * sync calls arrive here as `/cloud/<path of our API>`, for the partition they name. Only the routes
 * of cloudRoutes go on, to our API's own address with the account's token and the desktop marker,
 * both added here: the sidecar names no host and holds no token. No redirect is followed.
 *
 * A file's bytes go between the sidecar and our bucket as `/cloud/file?name=<name>`. The presigned
 * addresses our API answers stay here: the sidecar gets a name for each, good for one transfer of
 * its own partition in one direction. An address that isn't https on our bucket refuses the whole
 * answer. Bytes stream through, at most MAX_FILE_BYTES of them.
 *
 * Every call names its account, and goes only while the app is signed in to that one: asked in the
 * moment the token is added or a file's address is used, since somebody else may have signed in
 * after the sidecar made the call (UA-840).
 */
export class CloudGateway {
  private readonly routes: CloudRoute[];
  private readonly files = new Map<string, FileTarget>();

  constructor(private readonly options: CloudGatewayOptions) {
    const pushesVectors = !olderThan(LAST_ENGINE_THAT_PUSHES_VECTORS, options.engineVersion);
    this.routes = [...cloudRoutes(options.runnerId), ...(pushesVectors ? VECTOR_ROUTES : [])];
  }

  /** `/cloud<path>` on the host socket. */
  async handle(req: http.IncomingMessage, res: http.ServerResponse, partition: string, path: string, query: string): Promise<void> {
    if (path === FILE_PATH) return this.file(req, res, partition, new URLSearchParams(query).get('name') ?? '');
    const route = this.routes.find((r) => r.method === req.method && r.path === path);
    if (!route) {
      req.resume();
      return this.refuse(res, 'other', req.method ?? '', 403, CLOUD_CODES.CLOUD_NOT_ALLOWED);
    }
    return this.call(req, res, partition, route, query);
  }

  private async call(req: http.IncomingMessage, res: http.ServerResponse, partition: string, route: CloudRoute, query: string): Promise<void> {
    const started = Date.now();
    const { method, path } = route;
    const body = method === 'POST' ? await readUpTo(req, MAX_PUSH_BYTES) : (req.resume(), undefined);
    // Our API's own answer to a push over its limit, which the sidecar then splits.
    if (body === null) return this.refuse(res, path, method, 413, 'SYNC_TOO_LARGE');
    const health = path === HEALTH_ROUTE;
    const token = health || partition === LOCAL_PARTITION ? null : await this.options.token(partition);
    if (!health && (!token || !this.options.signedIn(partition))) return this.refuse(res, path, method, 401, CLOUD_CODES.ACCOUNT_NOT_SIGNED_IN);
    const left = new AbortController();
    res.once('close', () => left.abort());
    if (res.destroyed) return;
    const url = new URL(path, this.options.apiOrigin);
    url.search = query;
    const { callIdleMs = CALL_IDLE_MS, callTotalMs = CALL_TOTAL_MS } = this.options;
    const idle = health ? new IdleLimit(HEALTH_TIMEOUT_MS) : new IdleLimit(callIdleMs, callIdleMs + Buffer.byteLength(body ?? '') / PUSH_BYTES_PER_MS);
    const limits = AbortSignal.any([left.signal, idle.signal, AbortSignal.timeout(health ? HEALTH_TIMEOUT_MS : callTotalMs)]);
    res.once('close', () => idle.stop());
    let answer: Response;
    let ahead: number | null;
    let text: string | null = null;
    const sent = Date.now();
    try {
      answer = await this.options.fetch(url.href, {
        method,
        headers: { ...(token && { authorization: `Bearer ${token}` }), 'content-type': 'application/json', 'user-agent': this.options.userAgent },
        ...(body !== undefined && { body }),
        signal: limits,
        redirect: 'manual',
      });
      ahead = aheadBy(answer.headers.get('date'), sent, Date.now());
      idle.moved();
      if (path === FILES_ROUTE && answer.status === 200) text = await answer.text();
    } catch {
      return this.refuse(res, path, method, 502, CLOUD_CODES.CLOUD_UNREACHABLE);
    }
    if (answer.status === 401 && token) void this.options.tokenRejected(token);
    if (health && answer.status < 500) this.options.reachable?.();
    if (text !== null) {
      const named = this.keepAddresses(partition, parsed(text));
      if (!named) return this.refuse(res, path, method, 502, CLOUD_CODES.CLOUD_FILE_NOT_OURS);
      text = JSON.stringify(named);
    }
    this.options.log('cloud', { route: this.label(path), method, status: answer.status, ms: Date.now() - started });
    res.writeHead(answer.status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...(ahead !== null && { [AHEAD_HEADER]: String(ahead) }) });
    if (text !== null || !answer.body) {
      res.end(text ?? '');
      return;
    }
    // An answer that breaks off closes the sidecar's connection too, so it can't be taken for a whole one.
    await pipeline(Readable.from(moving(answer.body as ReadableStream<Uint8Array>, idle), { objectMode: false }), res, { signal: limits }).catch(() => res.destroy());
  }

  /** The answer with a name of ours in place of each address; null when an address isn't our bucket's. */
  private keepAddresses(partition: string, answer: unknown): Record<string, unknown> | null {
    if (!answer || typeof answer !== 'object' || Array.isArray(answer)) return null;
    const out: Record<string, unknown> = { ...answer };
    const kept: [string, FileTarget][] = [];
    for (const [field, method] of [['put', 'PUT'], ['get', 'GET']] as const) {
      const addresses = out[field] ?? {};
      if (typeof addresses !== 'object' || Array.isArray(addresses)) return null;
      const names: Record<string, string> = {};
      for (const [key, address] of Object.entries(addresses as Record<string, unknown>)) {
        const url = this.ownAddress(address);
        if (!url) return null;
        const id = randomUUID();
        kept.push([id, { url, method, partition }]);
        names[key] = id;
      }
      out[field] = names;
    }
    for (const [id, target] of kept) this.files.set(id, target);
    for (const id of this.files.keys()) {
      if (this.files.size <= MAX_FILES) break;
      this.files.delete(id);
    }
    return out;
  }

  private ownAddress(address: unknown): URL | null {
    if (typeof address !== 'string') return null;
    let url: URL;
    try {
      url = new URL(address);
    } catch {
      return null;
    }
    if (onAttachmentOrigin(url, this.options.fileOrigins)) return url;
    return this.options.allowLoopbackHttp && url.protocol === 'http:' && url.hostname === '127.0.0.1' ? url : null;
  }

  private async file(req: http.IncomingMessage, res: http.ServerResponse, partition: string, id: string): Promise<void> {
    const started = Date.now();
    const method = req.method ?? '';
    const target = this.files.get(id);
    if (!target || target.partition !== partition || target.method !== method) {
      req.resume();
      return this.refuse(res, 'files', method, 404, CLOUD_CODES.CLOUD_FILE_UNKNOWN);
    }
    this.files.delete(id);
    if (!this.options.signedIn(partition)) {
      req.resume();
      return this.refuse(res, 'files', method, 401, CLOUD_CODES.ACCOUNT_NOT_SIGNED_IN);
    }
    const up = method === 'PUT';
    const length = Number(req.headers['content-length'] ?? NaN);
    if (up && !(Number.isSafeInteger(length) && length <= MAX_FILE_BYTES)) {
      req.resume();
      return this.refuse(res, 'files', method, 413, CLOUD_CODES.CLOUD_FILE_TOO_LARGE);
    }
    const type = String(req.headers['content-type'] ?? '');
    let bytes = up ? length : 0;
    const log = (status: number, code?: string) => this.options.log('cloud', { route: 'files', method, status, ms: Date.now() - started, bytes, ...(code && { code }) });
    await new Promise<void>((resolve) => {
      const transport = target.url.protocol === 'https:' ? https : http;
      const upstream = transport.request(target.url, {
        method,
        headers: up ? { 'content-type': MEDIA_TYPE.test(type) ? type : 'application/octet-stream', 'content-length': length } : { 'accept-encoding': 'identity' },
        timeout: this.options.fileIdleMs ?? FILE_IDLE_MS,
      }, (answer) => {
        const status = answer.statusCode ?? 502;
        const declared = Number(answer.headers['content-length'] ?? 0);
        if (!up && status === 200 && declared <= MAX_FILE_BYTES) {
          res.writeHead(200, { 'content-type': 'application/octet-stream', ...(answer.headers['content-length'] && { 'content-length': declared }) });
          // A file that breaks off, or turns out too long, closes the sidecar's connection, so it can't be taken for a whole one.
          pipeline(answer, counted(MAX_FILE_BYTES, (size) => { bytes = size; }), res)
            .then(() => log(status), () => {
              res.destroy();
              log(0, CLOUD_CODES.CLOUD_UNREACHABLE);
            })
            .finally(resolve);
          return;
        }
        // The bucket's own words name the bucket and the key: only its status goes on.
        const code = !up && status === 200 ? CLOUD_CODES.CLOUD_FILE_TOO_LARGE : undefined;
        if (code) answer.destroy();
        else answer.resume();
        res.writeHead(code ? 413 : status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ...(code && { code }) }));
        log(code ? 413 : status, code);
        resolve();
      });
      upstream.on('timeout', () => upstream.destroy(new Error('the bucket stood still')));
      upstream.on('error', () => {
        req.resume();
        if (!res.headersSent) this.refuse(res, 'files', method, 502, CLOUD_CODES.CLOUD_UNREACHABLE);
        resolve();
      });
      res.once('close', () => {
        if (!res.writableFinished) upstream.destroy();
      });
      if (up) req.pipe(upstream);
      else {
        req.resume();
        upstream.end();
      }
    });
  }

  private label(path: string): string {
    return path.replace(this.options.runnerId, '{device}');
  }

  private refuse(res: http.ServerResponse, route: string, method: string, status: number, code: string): void {
    this.options.log('cloud refused', { route: this.label(route), method, status, code });
    if (res.destroyed) return;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: code, code }));
  }
}
