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
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface EngineReply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

/** One authenticated request over a Unix socket, its answer read whole. For small calls: health, version. */
export function engineRequest(socketPath: string, token: string, request: EngineRequest): Promise<EngineReply> {
  return new Promise((resolve, reject) => {
    const req = openRequest(socketPath, token, request, (res) => {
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
  const req = http.request({
    socketPath,
    method: request.method,
    path: request.path,
    headers: { ...request.headers, ...authHeaders(token, request.method, request.path), host: 'engine' },
    ...(request.timeoutMs && { timeout: request.timeoutMs }),
    ...(request.signal && { signal: request.signal }),
  }, onResponse);
  if (request.timeoutMs) req.on('timeout', () => req.destroy(new Error('the engine socket timed out')));
  return req;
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
  onRefused?: (what: { method: string; reason: 'unauthenticated' | 'idle' }) => void;
  nonces?: NonceCache;
  firstRequestMs?: number;
}

/**
 * An HTTP server that answers only authenticated requests (UA-606): a request without a valid
 * nonce and MAC gets `401 ENGINE_UNAUTHORIZED` and its connection is closed before any route runs;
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
    if (!verify(options.token, nonces, req.method ?? '', req.url ?? '', req.headers)) {
      options.onRefused?.({ method: req.method ?? '', reason: 'unauthenticated' });
      const body = JSON.stringify({ error: 'Not authenticated.', code: ENGINE_CODES.ENGINE_UNAUTHORIZED });
      res.writeHead(401, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), connection: 'close' });
      res.end(body, () => req.socket.destroy());
      return;
    }
    trusted.add(req.socket);
    void Promise.resolve(options.onRequest(req, res)).catch(() => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end();
    });
  });
  server.on('upgrade', (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    if (!options.onUpgrade || !verify(options.token, nonces, req.method ?? '', req.url ?? '', req.headers)) {
      options.onRefused?.({ method: req.method ?? '', reason: 'unauthenticated' });
      socket.end('HTTP/1.1 401 Unauthorized\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    trusted.add(socket);
    void Promise.resolve(options.onUpgrade(req, socket, head)).catch(() => socket.destroy());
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
