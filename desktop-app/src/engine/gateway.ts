import http from 'http';
import https from 'https';
import type net from 'net';
import type { Readable } from 'stream';
import { ADDRESS_DENIED, ConnectorCallError, MAX_ANSWER_BYTES } from '../connectors/mcpRemote';
import { pinnedLookup, readAnswer } from '../connectors/pinned';
import type { LogFields } from '../runner/log';
import { deniedText } from '../runner/mcp-bridge/questions';
import { type CredentialMap, STAGED_KEY_SUFFIX } from '../runner/secrets';
import { GATEWAY_CODES } from './contract';

/** The vault namespaces a vendor key is kept in (I-9 rule 2), each keyed `<partition>/<vendor>`. */
export type KeyNamespace = 'llm' | 'embedding' | 'search';

export interface VendorSpec {
  /** The vendor's API origin, with any path the vendor-relative paths sit under. */
  base: string;
  /** How the key goes on the request: `Authorization: Bearer`, or a header of the vendor's own. */
  auth: { bearer: true } | { header: string };
  /** The namespace the key is read from unless the path says otherwise (namespaceFor). */
  namespace: KeyNamespace;
  /** Paths that may be upgraded to a WebSocket: OpenAI Realtime, Gemini Live. */
  websocket?: RegExp;
}

/**
 * The vendors the sidecar reaches through the gateway (UA-607): the BYOK catalog's (graph/llm_factory.py),
 * the embedding vendors and web search. A vendor's host is the only host its requests go to.
 */
export const VENDORS: Readonly<Record<string, VendorSpec>> = {
  openai: { base: 'https://api.openai.com', auth: { bearer: true }, namespace: 'llm', websocket: /^\/v1\/realtime$/ },
  anthropic: { base: 'https://api.anthropic.com', auth: { header: 'x-api-key' }, namespace: 'llm' },
  google: { base: 'https://generativelanguage.googleapis.com', auth: { header: 'x-goog-api-key' }, namespace: 'llm', websocket: /^\/ws\/google\.ai\.generativelanguage\.v1(alpha|beta)\.GenerativeService\.BidiGenerateContent(Constrained)?$/ },
  xai: { base: 'https://api.x.ai', auth: { bearer: true }, namespace: 'llm' },
  mistral: { base: 'https://api.mistral.ai', auth: { bearer: true }, namespace: 'llm' },
  groq: { base: 'https://api.groq.com', auth: { bearer: true }, namespace: 'llm' },
  deepseek: { base: 'https://api.deepseek.com', auth: { bearer: true }, namespace: 'llm' },
  cohere: { base: 'https://api.cohere.com', auth: { bearer: true }, namespace: 'llm' },
  perplexity: { base: 'https://api.perplexity.ai', auth: { bearer: true }, namespace: 'llm' },
  together_ai: { base: 'https://api.together.xyz', auth: { bearer: true }, namespace: 'llm' },
  fireworks_ai: { base: 'https://api.fireworks.ai', auth: { bearer: true }, namespace: 'llm' },
  nvidia_nim: { base: 'https://integrate.api.nvidia.com', auth: { bearer: true }, namespace: 'llm' },
  voyage: { base: 'https://api.voyageai.com', auth: { bearer: true }, namespace: 'embedding' },
  tavily: { base: 'https://api.tavily.com', auth: { bearer: true }, namespace: 'search' },
};

/** Embedding calls of vendors that do chat too: their key may be the account's embedding key. */
const EMBEDDING_PATHS: Readonly<Record<string, RegExp>> = {
  openai: /^\/v1\/embeddings$/,
  google: /:(batchEmbedContents|embedContent)$/,
  cohere: /^\/v[12]\/embed$/,
  mistral: /^\/v1\/embeddings$/,
};

/** The namespace a call's key comes from: the vendor's, or `embedding` for a chat vendor's embedding path. */
export function namespaceFor(vendor: string, path: string): KeyNamespace {
  const spec = VENDORS[vendor];
  if (!spec) return 'llm';
  return EMBEDDING_PATHS[vendor]?.test(path) ? 'embedding' : spec.namespace;
}

/** The env name that points a vendor elsewhere in an unpackaged app (tests): GENFLOWLY_GATEWAY_OPENAI_URL. */
export function overrideName(vendor: string): string {
  return `GENFLOWLY_GATEWAY_${vendor.toUpperCase()}_URL`;
}

/**
 * Each vendor's base URL: the table's, or in an unpackaged app (never a release: an environment
 * variable must not be able to send the person's keys elsewhere) the override's.
 */
export function vendorBases(env: NodeJS.ProcessEnv, allowOverride: boolean): Record<string, URL> {
  return Object.fromEntries(Object.entries(VENDORS).map(([vendor, spec]) => {
    const given = allowOverride ? env[overrideName(vendor)] : undefined;
    return [vendor, new URL(given || spec.base)];
  }));
}

/** Where a connector's calls may go, and what it adds to each: from the Build store and the vault. */
export interface ConnectorTarget {
  /** Its address: an MCP server's URL, or the first origin an OpenAPI connector's operations call. */
  base: URL;
  /** Every origin it may call. */
  origins: string[];
  /** Its own headers, already rendered with its credentials (MCP connectors). */
  headers: Record<string, string>;
  /** Its credentials, for `{{credential.x}}` the sidecar leaves in a header or the query. */
  credentials: CredentialMap;
  /** The checked addresses a call to one of its origins may use, looked up now; throws a ConnectorCallError when it may not be reached (UA-801). The person isn't asked for a `caller` that no longer waits. */
  reach(origin: URL, caller?: AbortSignal): Promise<readonly string[]>;
}

export interface GatewayOptions {
  /** A vendor key from the vault: namespace, partition, vendor. Null when none is kept. */
  key(namespace: KeyNamespace, partition: string, vendor: string): Promise<string | null>;
  /** A connector the partition holds, ready to call; null when it has none by that id or no key for it. */
  connector(partition: string, id: string): Promise<ConnectorTarget | null>;
  log(event: string, fields?: LogFields): void;
  bases?: Record<string, URL>;
  /** Extra roots of trust, for tests' own certificates; never set in a release. */
  ca?: string | Buffer;
  /** http to 127.0.0.1 allowed (unpackaged tests); a release is https only. */
  allowLoopbackHttp?: boolean;
  /** Tests only: where a connection to a connector's checked address really goes. */
  dial?: (address: string) => string;
  timeoutMs?: number;
}

/** The header that sends a call on the staged key (`staged`) instead of the one in use. */
export const KEY_SLOT_HEADER = 'x-engine-key-slot';
/** The vendor name a staged key is asked for under: the keys port keeps it as `<partition>/<vendor>#staged`. */
export { STAGED_KEY_SUFFIX };
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host']);
/** What the sidecar's request never carries on: our own headers. */
const OURS = new Set(['x-identity']);
/**
 * Auth the sidecar's request never carries on as it came: it holds no key. On a connector call a
 * header that names a `{{credential.x}}` is filled in and kept; any other is dropped.
 */
const AUTH = new Set(['authorization', 'proxy-authorization', 'x-api-key', 'x-goog-api-key', 'api-key', 'apikey', 'x-auth-token', 'x-access-token', 'cookie']);
const TLS_ERRORS = /^(CERT_|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED|ERR_TLS_|ERR_SSL_|HOSTNAME_MISMATCH)/;
const PLACEHOLDER = /\{\{\s*credential\.([A-Za-z0-9_]+)\s*\}\}/g;
const PLACEHOLDER_TEST = /\{\{\s*credential\.[A-Za-z0-9_]+\s*\}\}/;

/** A Google query without its `key` parameter: the key goes in x-goog-api-key, and a placeholder the sidecar's SDK put there goes nowhere. */
export function withoutKeyParam(query: string): string {
  const params = new URLSearchParams(query.replace(/^\?/, ''));
  if (!params.has('key')) return query;
  params.delete('key');
  const rest = params.toString();
  return rest ? `?${rest}` : '';
}
/** How long a vendor may take to answer a WebSocket upgrade. */
const UPGRADE_TIMEOUT_MS = 30_000;
/** The most of an error answer read to take a key out of it; past it the answer is replaced. */
const MAX_ERROR_BODY = 256 * 1024;

class GatewayError extends Error {
  /** `words`: the refusal for whoever called, where the code alone doesn't say what to do. */
  constructor(readonly status: number, readonly code: string, readonly words?: string) {
    super(code);
  }
}

/** Every occurrence of each secret replaced. */
function scrubbed(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) if (secret && secret.length >= 8) out = out.split(secret).join('[key]');
  return out;
}

/** `{{credential.x}}` filled in from the connector's credentials; a missing one is refused. */
function fillCredentials(value: string, credentials: CredentialMap): string {
  return value.replace(PLACEHOLDER, (_match, name: string) => {
    if (!Object.prototype.hasOwnProperty.call(credentials, name)) throw new GatewayError(400, GATEWAY_CODES.VENDOR_KEY_MISSING);
    return credentials[name];
  });
}

/** The target URL: the base's origin, its path, then the vendor-relative path and the query, on the base's host only. */
export function targetUrl(base: URL, rest: string, query: string): URL {
  const basePath = base.pathname.replace(/\/+$/, '');
  const relative = rest ? `/${rest.replace(/^\/+/, '')}` : '';
  const url = new URL(base.origin);
  url.pathname = `${basePath}${relative}` || '/';
  url.search = query;
  if (url.host !== base.host || url.protocol !== base.protocol) throw new GatewayError(403, GATEWAY_CODES.VENDOR_NOT_ALLOWED);
  return url;
}

interface Routed {
  vendor: string;
  url: URL;
  headers: Record<string, string>;
  secrets: string[];
  namespace: KeyNamespace | 'connector';
  /** A connector's: the only addresses the call may connect to. A vendor's host is ours to name. */
  addresses?: readonly string[];
}

/**
 * The vendor gateway (UA-607, I-9 rule 3): the sidecar's vendor calls arrive on the host socket as
 * `ANY /vendor/{vendor}/<path>`, where vendor is one of VENDORS or `connector:<id>`. The gateway adds
 * key of the partition the request names (X-Engine-Partition) from the vault, sends the call over verified TLS to the vendor's own
 * host and nowhere else, and streams both bodies through unchanged, SSE included; OpenAI Realtime and
 * Gemini Live upgrade to a WebSocket and are piped both ways. The log has the vendor, the method, the
 * status, the time and the byte counts, never a path, a query, a header or a body; an error answer has
 * the key taken out of it, and the gateway's own refusals are codes. The sidecar never holds a key.
 */
export class VendorGateway {
  private readonly bases: Record<string, URL>;
  private readonly seen = new Set<string>();
  private readonly agent: https.Agent;

  constructor(private readonly options: GatewayOptions) {
    this.bases = options.bases ?? vendorBases({}, false);
    this.agent = new https.Agent({ keepAlive: true, ...(options.ca && { ca: options.ca }) });
  }

  /** Every key the gateway has read this session, for the log's scrub list. */
  keysSeen(): string[] {
    return [...this.seen];
  }

  /** A key the keys port was handed, scrubbed from the logs from now on as the ones read are. */
  scrubAlso(secret: string): void {
    if (secret.length >= 8) this.seen.add(secret);
  }

  close(): void {
    this.agent.destroy();
  }

  /** `/vendor/...` on the host socket. */
  async handle(req: http.IncomingMessage, res: http.ServerResponse, partition: string, vendor: string, rest: string, query: string): Promise<void> {
    const started = Date.now();
    const left = new AbortController();
    res.once('close', () => left.abort());
    let routed: Routed;
    try {
      routed = await this.route(req, partition, vendor, rest, query, left.signal);
    } catch (error) {
      this.refuse(res, vendor, req.method ?? '', error, started);
      req.resume();
      return;
    }
    // Finding the key, or the person's answer to a question, can take longer than the sidecar waits: a call nobody waits for isn't made.
    if (left.signal.aborted) return;
    const { url, headers, secrets, addresses } = routed;
    let sent = 0;
    let received = 0;
    req.on('data', (chunk: Buffer) => { sent += chunk.length; });
    const transport = url.protocol === 'https:' ? https : http;
    const upstream = transport.request(url, {
      method: req.method,
      headers,
      // A connector's call has a connection of its own: a pooled one may lead to an address that was checked for another connector.
      ...(addresses ? { agent: false, lookup: pinnedLookup(addresses, this.options.dial), ...(this.options.ca && { ca: this.options.ca }) } : url.protocol === 'https:' && { agent: this.agent }),
      timeout: this.options.timeoutMs ?? 10 * 60_000,
    }, (answer) => {
      const status = answer.statusCode ?? 502;
      const outHeaders = this.answerHeaders(answer.headers);
      let body: Readable = answer;
      if (addresses) {
        // A connector's server is not one of ours to trust: its answer has a size limit, compressed or not.
        try {
          const read = readAnswer(answer, MAX_ANSWER_BYTES);
          body = read.body;
          if (read.decoded) for (const name of ['content-encoding', 'content-length']) delete outHeaders[name];
        } catch (error) {
          answer.destroy();
          this.refuse(res, vendor, req.method ?? '', error, started);
          return;
        }
      }
      const done = () => this.logCall(routed, req.method ?? '', status, started, sent, received);
      if (status >= 400) {
        const chunks: Buffer[] = [];
        let size = 0;
        body.on('data', (chunk: Buffer) => {
          received += chunk.length;
          size += chunk.length;
          if (size <= MAX_ERROR_BODY) chunks.push(chunk);
        });
        body.on('end', () => {
          const text = size <= MAX_ERROR_BODY ? scrubbed(Buffer.concat(chunks).toString('utf8'), secrets) : JSON.stringify({ error: { message: 'The vendor\'s error was too long to pass on.' } });
          delete outHeaders['content-length'];
          delete outHeaders['content-encoding'];
          res.writeHead(status, outHeaders);
          res.end(text);
          done();
        });
        body.on('error', () => res.destroy());
        return;
      }
      res.writeHead(status, outHeaders);
      res.flushHeaders();
      body.on('data', (chunk: Buffer) => { received += chunk.length; });
      body.pipe(res);
      body.on('end', done);
      body.on('error', () => res.destroy());
    });
    upstream.on('timeout', () => upstream.destroy(new Error('the vendor timed out')));
    upstream.on('error', (error: NodeJS.ErrnoException) => {
      const code = TLS_ERRORS.test(String(error.code ?? '')) ? GATEWAY_CODES.VENDOR_TLS : GATEWAY_CODES.VENDOR_UNREACHABLE;
      if (res.headersSent) {
        res.destroy();
        this.logCall(routed, req.method ?? '', 0, started, sent, received, code);
        return;
      }
      this.refuse(res, vendor, req.method ?? '', new GatewayError(502, code), started);
    });
    res.on('close', () => {
      if (!res.writableFinished) upstream.destroy();
    });
    req.pipe(upstream);
  }

  /** A WebSocket upgrade on `/vendor/...`: only the vendor's realtime paths, piped both ways once the vendor answers 101. */
  async upgrade(req: http.IncomingMessage, socket: net.Socket, head: Buffer, partition: string, vendor: string, rest: string, query: string): Promise<void> {
    socket.on('error', () => socket.destroy());
    const started = Date.now();
    const spec = VENDORS[vendor];
    let routed: Routed;
    try {
      if (!spec?.websocket || !spec.websocket.test(`/${rest}`)) throw new GatewayError(403, GATEWAY_CODES.VENDOR_NOT_ALLOWED);
      routed = await this.route(req, partition, vendor, rest, query);
    } catch (error) {
      const status = error instanceof GatewayError ? error.status : 502;
      this.options.log('gateway refused', { vendor: this.vendorLabel(vendor), method: 'GET', status, code: error instanceof GatewayError ? error.code : GATEWAY_CODES.VENDOR_UNREACHABLE, upgrade: true });
      if (socket.writable) socket.end(`HTTP/1.1 ${status} Refused\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
      return;
    }
    if (socket.destroyed) return;
    const { url, headers } = routed;
    const transport = url.protocol === 'https:' ? https : http;
    const upstream = transport.request(url, {
      method: 'GET',
      headers: { ...headers, connection: 'Upgrade', upgrade: String(req.headers.upgrade ?? 'websocket') },
      ...(url.protocol === 'https:' && { agent: false as const, ...(this.options.ca && { ca: this.options.ca }) }),
    });
    // A vendor that never answers the upgrade doesn't hold the sidecar's socket open.
    upstream.setTimeout(UPGRADE_TIMEOUT_MS, () => upstream.destroy(Object.assign(new Error('the vendor did not answer the upgrade'), { code: 'ETIMEDOUT' })));
    socket.once('close', () => upstream.destroy());
    upstream.on('upgrade', (answer, upstreamSocket, upstreamHead) => {
      upstreamSocket.setTimeout(0);
      const lines = [`HTTP/1.1 101 Switching Protocols`];
      for (const [name, value] of Object.entries(answer.headers)) {
        for (const one of Array.isArray(value) ? value : [value ?? '']) lines.push(`${name}: ${one}`);
      }
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (upstreamHead.length) socket.write(upstreamHead);
      if (head.length) upstreamSocket.write(head);
      upstreamSocket.pipe(socket);
      socket.pipe(upstreamSocket);
      const end = () => {
        socket.destroy();
        upstreamSocket.destroy();
      };
      socket.on('close', end);
      upstreamSocket.on('close', end);
      socket.on('error', end);
      upstreamSocket.on('error', end);
      this.logCall(routed, 'GET', 101, started, 0, 0);
    });
    upstream.on('response', (answer) => {
      if (socket.writable) socket.end(`HTTP/1.1 ${answer.statusCode ?? 502} Refused\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
      answer.resume();
      this.logCall(routed, 'GET', answer.statusCode ?? 502, started, 0, 0);
    });
    upstream.on('error', (error: NodeJS.ErrnoException) => {
      const code = TLS_ERRORS.test(String(error.code ?? '')) ? GATEWAY_CODES.VENDOR_TLS : GATEWAY_CODES.VENDOR_UNREACHABLE;
      if (socket.writable) socket.end('HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
      this.logCall(routed, 'GET', 502, started, 0, 0, code);
    });
    upstream.end();
  }

  /** The call for `partition`, the one the sidecar's request names (X-Engine-Partition), never whoever the app is now. */
  private async route(req: http.IncomingMessage, partition: string, vendor: string, rest: string, query: string, caller?: AbortSignal): Promise<Routed> {
    const connectorCall = vendor.startsWith('connector:');
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      const lower = name.toLowerCase();
      if (value === undefined || HOP_BY_HOP.has(lower) || OURS.has(lower) || lower.startsWith('x-engine-')) continue;
      const joined = Array.isArray(value) ? value.join(', ') : value;
      if (AUTH.has(lower) && !(connectorCall && PLACEHOLDER_TEST.test(joined))) continue;
      headers[lower] = joined;
    }
    // Error bodies are read to take the key out, which needs them as text.
    headers['accept-encoding'] = 'identity';
    if (connectorCall) {
      const id = vendor.slice('connector:'.length);
      const connector = id ? await this.options.connector(partition, id) : null;
      if (!connector) throw new GatewayError(404, GATEWAY_CODES.VENDOR_KEY_MISSING);
      const origin = typeof req.headers['x-engine-origin'] === 'string' ? req.headers['x-engine-origin'] : null;
      if (origin && !connector.origins.includes(origin)) throw new GatewayError(403, GATEWAY_CODES.VENDOR_NOT_ALLOWED);
      const base = origin ? new URL(origin) : connector.base;
      this.checkScheme(base);
      const addresses = await connector.reach(base, caller).catch((error: unknown) => {
        if (!(error instanceof ConnectorCallError)) throw error;
        throw new GatewayError(403, error.code, error.code === ADDRESS_DENIED ? deniedText(error.params.address, new Date(error.params.until)) : undefined);
      });
      const url = targetUrl(base, rest, query ? `?${fillCredentials(query.replace(/^\?/, ''), connector.credentials)}` : '');
      for (const [name, value] of Object.entries(headers)) headers[name] = fillCredentials(value, connector.credentials);
      for (const [name, value] of Object.entries(connector.headers)) headers[name.toLowerCase()] = value;
      headers.host = url.host;
      const secrets = Object.values(connector.credentials).filter((v) => v.length >= 8);
      for (const secret of secrets) this.seen.add(secret);
      return { vendor, url, headers, secrets, namespace: 'connector', addresses };
    }
    const spec = VENDORS[vendor];
    const base = this.bases[vendor];
    if (!spec || !base) throw new GatewayError(404, GATEWAY_CODES.VENDOR_UNKNOWN);
    this.checkScheme(base);
    const url = targetUrl(base, rest, vendor === 'google' ? withoutKeyParam(query) : query);
    const namespace = namespaceFor(vendor, `/${rest}`);
    // A key being checked before it is kept (the keys port's staged slot): that one, and no fallback.
    const staged = req.headers[KEY_SLOT_HEADER] === 'staged';
    let key = await this.options.key(namespace, partition, staged ? `${vendor}${STAGED_KEY_SUFFIX}` : vendor);
    if (!key && !staged && namespace === 'embedding' && spec.namespace === 'llm') key = await this.options.key('llm', partition, vendor);
    if (!key) throw new GatewayError(401, GATEWAY_CODES.VENDOR_KEY_MISSING);
    this.seen.add(key);
    if ('bearer' in spec.auth) headers.authorization = `Bearer ${key}`;
    else headers[spec.auth.header] = key;
    headers.host = url.host;
    return { vendor, url, headers, secrets: [key], namespace };
  }

  private checkScheme(base: URL): void {
    if (base.protocol === 'https:') return;
    if (base.protocol === 'http:' && this.options.allowLoopbackHttp && (base.hostname === '127.0.0.1' || base.hostname === 'localhost')) return;
    throw new GatewayError(403, GATEWAY_CODES.VENDOR_NOT_ALLOWED);
  }

  private answerHeaders(headers: http.IncomingHttpHeaders): Record<string, string | string[]> {
    const out: Record<string, string | string[]> = {};
    for (const [name, value] of Object.entries(headers)) {
      if (value === undefined || HOP_BY_HOP.has(name.toLowerCase()) || name.toLowerCase() === 'set-cookie') continue;
      out[name] = value;
    }
    return out;
  }

  private vendorLabel(vendor: string): string {
    return vendor.startsWith('connector:') ? 'connector' : VENDORS[vendor] ? vendor : 'unknown';
  }

  private refuse(res: http.ServerResponse, vendor: string, method: string, error: unknown, started: number): void {
    const status = error instanceof GatewayError ? error.status : 502;
    const code = error instanceof GatewayError ? error.code : GATEWAY_CODES.VENDOR_UNREACHABLE;
    this.options.log('gateway refused', { vendor: this.vendorLabel(vendor), method, status, code, ms: Date.now() - started });
    if (res.headersSent) {
      res.destroy();
      return;
    }
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: code, code, ...(error instanceof GatewayError && error.words && { message: error.words }) }));
  }

  private logCall(routed: Routed, method: string, status: number, started: number, sent: number, received: number, code?: string): void {
    this.options.log('gateway', { vendor: this.vendorLabel(routed.vendor), method, status, ms: Date.now() - started, sent, received, ...(code && { code }) });
  }
}

/** The origins an OpenAPI connector's operations call, from each operation's request URL template. */
export function operationOrigins(operations: readonly unknown[]): string[] {
  const origins = new Set<string>();
  for (const operation of operations) {
    let request: unknown = (operation as { request?: unknown } | null)?.request;
    if (typeof request === 'string') {
      try {
        request = JSON.parse(request);
      } catch {
        continue;
      }
    }
    const template = (request as { url?: unknown } | null)?.url;
    if (typeof template !== 'string') continue;
    const head = template.split('{{')[0];
    try {
      const url = new URL(head);
      if (url.protocol === 'https:') origins.add(url.origin);
    } catch {
      // A template whose origin is itself templated: not callable through the gateway.
    }
  }
  return [...origins].sort();
}
