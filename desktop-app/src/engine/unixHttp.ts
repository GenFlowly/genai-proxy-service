import fs from 'fs';
import http from 'http';
import type net from 'net';
import { authHeaders, NonceCache, verify } from './auth';
import { ENGINE_CODES } from './contract';

/** How long a new connection may take to send a request that authenticates before it is dropped. */
export const FIRST_REQUEST_MS = 5_000;

export interface EngineRequest {
  method: string;
  /** Path and query, as sent. */
  path: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
  /** The partition the request acts for (X-Engine-Partition); left out, none is sent. */
  partition?: string | null;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * A request that changes something goes on a connection of its own: a kept one the sidecar has just closed fails only once
 * the request is written to it (EPIPE), and a change is never sent twice. A read may take a kept one.
 */
export function needsOwnConnection(method: string): boolean {
  return method !== 'GET' && method !== 'HEAD';
}

export interface EngineReply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

/** One authenticated request over a Unix socket, its answer read whole. For small calls: health, version. */
export function engineRequest(socketPath: string, token: string, request: EngineRequest): Promise<EngineReply> {
  // Node states no length for a DELETE's body, which the sidecar then reads as the next call.
  const headers = { ...request.headers, ...(request.body && { 'content-length': String(Buffer.byteLength(request.body)) }) };
  return new Promise((resolve, reject) => {
    const req = openRequest(socketPath, token, { ...request, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(request.body);
  });
}

/**
 * An authenticated request over a Unix socket whose answer is handed over as it comes, for
 * streams. The caller writes the body (or pipes into it) and ends it.
 */
export function openRequest(socketPath: string, token: string, request: EngineRequest, onResponse: (res: http.IncomingMessage) => void): http.ClientRequest {
  const own = needsOwnConnection(request.method) ? new http.Agent({ keepAlive: true, maxSockets: 1 }) : undefined;
  const req = http.request({
    socketPath,
    method: request.method,
    path: request.path,
    headers: { ...request.headers, ...authHeaders(token, request.method, request.path, request.partition ?? null), host: 'engine' },
    ...(request.timeoutMs && { timeout: request.timeoutMs }),
    ...(request.signal && { signal: request.signal }),
    ...(own && { agent: own }),
  }, onResponse);
  // Its own keep-alive agent, not `agent: false`: that asks the sidecar to close once it answers, and an answer that comes
  // before the whole body (a refusal) would then make the rest of the body fail to write (EPIPE) instead of arriving.
  if (own) req.once('close', () => own.destroy());
  if (request.timeoutMs) req.on('timeout', () => req.destroy(new Error('the engine socket timed out')));
  return req;
}

/** The partition each authenticated request acts for, as its X-Engine-Partition said; null without one. */
const partitions = new WeakMap<http.IncomingMessage, string | null>();

/** The partition an authenticated request acts for (X-Engine-Partition); null when it named none. */
export function requestPartition(req: http.IncomingMessage): string | null {
  return partitions.get(req) ?? null;
}

/** Every connection of each server, upgraded ones included, which http's own close no longer tracks. */
const connections = new WeakMap<http.Server, Set<net.Socket>>();

export type RequestHandler = (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>;
export type UpgradeHandler = (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => void | Promise<void>;

export interface AuthedServerOptions {
  token: string;
  onRequest: RequestHandler;
  onUpgrade?: UpgradeHandler;
  /** Each refusal, with what was refused; never a header's value. */
  onRefused?: (what: { method: string; reason: 'malformed' | 'mac' | 'time' | 'replay' | 'idle' }) => void;
  nonces?: NonceCache;
  firstRequestMs?: number;
}

/**
 * An HTTP server that answers only authenticated requests (UA-606, contract v2): a request without
 * a valid nonce, time and MAC, or a replay, gets `401 ENGINE_UNAUTHORIZED` and its connection is
 * closed before any route runs;
 * a connection that sends nothing that authenticates within FIRST_REQUEST_MS is dropped; an
 * upgrade (WebSocket) is held to the same rule.
 */
export function authedServer(options: AuthedServerOptions): http.Server {
  const nonces = options.nonces ?? new NonceCache();
  const trusted = new WeakSet<net.Socket>();
  const server = http.createServer({ requestTimeout: 0 });
  server.headersTimeout = options.firstRequestMs ?? FIRST_REQUEST_MS;
  const open = new Set<net.Socket>();
  connections.set(server, open);
  server.on('connection', (socket: net.Socket) => {
    open.add(socket);
    socket.once('close', () => open.delete(socket));
    const timer = setTimeout(() => {
      if (trusted.has(socket)) return;
      options.onRefused?.({ method: '', reason: 'idle' });
      socket.destroy();
    }, options.firstRequestMs ?? FIRST_REQUEST_MS);
    timer.unref();
    socket.once('close', () => clearTimeout(timer));
  });
  server.on('request', (req: http.IncomingMessage, res: http.ServerResponse) => {
    const checked = verify(options.token, nonces, req.method ?? '', req.url ?? '', req.headers);
    if (!checked.ok) {
      options.onRefused?.({ method: req.method ?? '', reason: checked.reason });
      const body = JSON.stringify({ error: 'Not authenticated.', code: ENGINE_CODES.ENGINE_UNAUTHORIZED });
      res.writeHead(401, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), connection: 'close' });
      res.end(body, () => req.socket.destroy());
      return;
    }
    trusted.add(req.socket);
    partitions.set(req, checked.partition);
    void Promise.resolve(options.onRequest(req, res)).catch(() => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end();
    });
  });
  server.on('upgrade', (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    // A sidecar that hangs up mid-upgrade (while a key is read from the Keychain) must not throw EPIPE out of the main process.
    socket.on('error', () => socket.destroy());
    const checked = options.onUpgrade ? verify(options.token, nonces, req.method ?? '', req.url ?? '', req.headers) : ({ ok: false, reason: 'malformed' } as const);
    if (!checked.ok) {
      options.onRefused?.({ method: req.method ?? '', reason: checked.reason });
      socket.end('HTTP/1.1 401 Unauthorized\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    trusted.add(socket);
    partitions.set(req, checked.partition);
    void Promise.resolve(options.onUpgrade!(req, socket, head)).catch(() => socket.destroy());
  });
  return server;
}

/** Listens on a Unix socket, mode 0600, removing a stale one first. */
export function listenOn(server: http.Server, socketPath: string): Promise<void> {
  fs.rmSync(socketPath, { force: true });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      fs.chmodSync(socketPath, 0o600);
      resolve();
    });
  });
}

/** Closes the server and every connection on it. */
export function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
    for (const socket of connections.get(server) ?? []) socket.destroy();
  });
}
