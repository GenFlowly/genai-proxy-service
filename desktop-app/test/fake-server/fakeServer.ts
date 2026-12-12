import http from 'http';
import type { AddressInfo } from 'net';

export interface RecordedRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  at: number;
}

/** A route's reply: JSON (the default), an HTML page, or a redirect to `redirect`. */
export interface RouteReply {
  status?: number;
  json?: unknown;
  html?: string;
  redirect?: string;
}

export type RouteHandler = (request: RecordedRequest) => RouteReply | Promise<RouteReply>;

interface Fault {
  /** Matches the path exactly, or any path when omitted. */
  path?: string;
  /** Which matching call to hit, counting from 1. */
  onCall: number;
  kind: 'status' | 'drop' | 'delay';
  status?: number;
  delayMs?: number;
}

/** The stub page the window loads in CI mode: one API call with a bearer token, and links. */
export const STUB_TOKEN = 'stub-token-0123456789';

export function stubPage(): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Stub</title></head>
<body>
<h1>Stub page</h1>
<a id="external" href="https://example.com/outside">An outside link</a>
<a id="inside" href="/second">Another page here</a>
<p id="status">loading</p>
<script>
fetch('/api/ping', { headers: { Authorization: 'Bearer ${STUB_TOKEN}' } })
  .then(function (r) { document.getElementById('status').textContent = 'pinged ' + r.status; })
  .catch(function (e) { document.getElementById('status').textContent = 'failed ' + e; });
</script>
</body></html>`;
}

/**
 * An in-process stand-in for our server. It records every request, serves the stub page, and can
 * fail on purpose, so tests can check retries, order and idempotency.
 */
export class FakeServer {
  readonly requests: RecordedRequest[] = [];
  private readonly routes = new Map<string, RouteHandler>();
  private readonly faults: Fault[] = [];
  private readonly callCounts = new Map<string, number>();
  private server: http.Server | null = null;

  constructor() {
    this.route('GET /', () => ({ html: stubPage() }));
    this.route('GET /second', () => ({ html: '<!doctype html><title>Second</title><h1>Second page</h1>' }));
    this.route('GET /api/ping', () => ({ json: { ok: true } }));
  }

  /** Adds or replaces the handler for "METHOD /path". */
  route(key: string, handler: RouteHandler): this {
    this.routes.set(key, handler);
    return this;
  }

  /** The nth call to a path (or any path) answers with this status instead. */
  failWithStatus(onCall: number, status: number, path?: string): this {
    this.faults.push({ onCall, kind: 'status', status, path });
    return this;
  }

  /** The nth call to a path (or any path) has its connection dropped. */
  dropConnection(onCall: number, path?: string): this {
    this.faults.push({ onCall, kind: 'drop', path });
    return this;
  }

  /** The nth call to a path (or any path) waits before answering. */
  delay(onCall: number, delayMs: number, path?: string): this {
    this.faults.push({ onCall, kind: 'delay', delayMs, path });
    return this;
  }

  requestsTo(path: string): RecordedRequest[] {
    return this.requests.filter((r) => r.path === path);
  }

  get url(): string {
    if (!this.server) throw new Error('FakeServer is not started');
    const { port } = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${port}`;
  }

  async start(): Promise<this> {
    this.server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    return this;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private takeFault(path: string): Fault | undefined {
    const counts = [path, '*'];
    for (const key of counts) this.callCounts.set(key, (this.callCounts.get(key) ?? 0) + 1);
    return this.faults.find((fault) => {
      const count = this.callCounts.get(fault.path ?? '*') ?? 0;
      return (fault.path === undefined || fault.path === path) && fault.onCall === count;
    });
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const path = (req.url ?? '/').split('?')[0];
    const recorded: RecordedRequest = {
      method: req.method ?? 'GET',
      path,
      headers: req.headers,
      body: Buffer.concat(chunks).toString('utf8'),
      at: Date.now(),
    };
    this.requests.push(recorded);

    const fault = this.takeFault(path);
    if (fault?.kind === 'drop') {
      req.socket.destroy();
      return;
    }
    if (fault?.kind === 'delay') await new Promise((r) => setTimeout(r, fault.delayMs));
    if (fault?.kind === 'status') {
      res.writeHead(fault.status ?? 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'injected failure' }));
      return;
    }

    const handler = this.routes.get(`${recorded.method} ${path}`);
    if (!handler) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
      return;
    }
    const result = await handler(recorded);
    if (result.redirect !== undefined) {
      res.writeHead(result.status ?? 302, { location: result.redirect });
      res.end();
      return;
    }
    if (result.html !== undefined) {
      res.writeHead(result.status ?? 200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(result.html);
      return;
    }
    res.writeHead(result.status ?? 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result.json ?? {}));
  }
}
