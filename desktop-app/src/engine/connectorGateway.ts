import crypto from 'crypto';
import type http from 'http';
import type { HeldConnectors } from '../connectors/held';
import type { ConnectorKeys, HeldKey } from '../connectors/keys';
import { isInternalName } from '../connectors/safeClient';
import { operationOrigins } from '../connectors/origins';
import { ADDRESS_DENIED, ADDRESS_NOT_ALLOWED, type CheckedServer, checkServer, checkServerUrl, ConnectorCallError, type FoundServer, KEY_DENIED, MAX_ANSWER_BYTES, MCP_TIMEOUT_MS, type Permit, type RemoteOptions, renderHeaders } from '../connectors/mcpRemote';
import { pinnedFetch } from '../connectors/pinned';
import { byteNeedles, needles, type ByteNeedle, withoutBytes } from '../connectors/redact';
import type { LogFields } from '../runner/log';
import type { AddressPurpose, ConnectorAddressGate } from '../runner/mcp-bridge/addressApproval';
import type { AskedBy } from '../runner/mcp-bridge/questions';
import type { StoredConnector } from '../store/buildStore';
import type { ItemSource } from './items';

/**
 * The connector gateway (UA-962, P-UA-57 rule B): the sidecar's connector calls arrive on the host
 * socket naming the partition (X-Engine-Partition) and a saved connector, or a draft the facade
 * made for a discovery or a preview the person started. Nothing of where a call goes comes from the
 * request: an MCP connector's address is its saved one; an API operation's is its saved origin, with
 * the rendered path checked against its saved template. The key is the partition's own, from the
 * vault, put only where the saved templates put it: the sidecar holds markers (`gateway.key.<name>.`)
 * and a marker anywhere else refuses the call. A server on a private address is put to the person
 * first, so is a key that was never allowed to go to its address, and the connection goes to the
 * addresses that were checked. No redirect is followed. An answer that quotes the key has it
 * replaced by its marker, which the engine's own redact then shows as the cloud does. The log has the
 * route, the kind, the method, the status, the time and the byte counts; never a connector, an
 * address, a path, a query, a header or a body.
 */

/** The marker the sidecar holds in place of a credential's value (hosts/mac/credentials.py). */
export const marker = (name: string): string => `gateway.key.${name}.`;
const MARKER = /gateway\.key\.([A-Za-z0-9_]+)\./g;
const hasMarker = (text: string): boolean => new RegExp(MARKER.source).test(text);

/** The gateway's refusals; the engine words the catalog's (graph_tools/messages.py) as the cloud does. */
export const CONNECTOR_GATEWAY_CODES = {
  NOT_FOUND: 'CONNECTOR_NOT_FOUND',
  ROUTE_UNKNOWN: 'CONNECTOR_ROUTE_UNKNOWN',
  DRAFT_UNKNOWN: 'CONNECTOR_DRAFT_UNKNOWN',
  KEY_NOT_ON_MAC: 'CONNECTOR_KEY_NOT_ON_MAC',
  ACCOUNT_NOT_IN_USE: 'CONNECTOR_ACCOUNT_NOT_IN_USE',
  KEY_PLACE: 'TOOL_KEY_PLACE_NOT_ALLOWED',
  UNREACHABLE: 'CONNECTOR_UNREACHABLE',
  TLS: 'CONNECTOR_TLS',
  TOO_LARGE: 'CONNECTOR_REQUEST_TOO_LARGE',
} as const;

/** The header a refusal of the gateway's own carries; an upstream answer never does. */
export const REFUSED_HEADER = 'x-engine-refused';
export const TICKET_HEADER = 'x-engine-ticket';
export const AGENT_HEADER = 'x-engine-agent';
/** The header the facade gives the sidecar a draft's id in (vaultHalf.ts). */
export const DRAFT_HEADER = 'x-connector-draft';

/** How long a draft lives: a discovery or a preview, from the page's call to its answer. */
const DRAFT_MS = 2 * 60_000;
/** The most of a request the sidecar sends, read to look for markers. */
const MAX_REQUEST_BYTES = 4 * 1024 * 1024;
/** The most of an API's answer read: above the engine's own cap (safe_client.DEFAULT_MAX_RESPONSE_BYTES), which then cuts it. */
const MAX_OPERATION_ANSWER = 1024 * 1024;
/** routes/connectors.py _MAX_SPEC_BYTES, and one byte more, so the engine tells a spec that was too long. */
const MAX_SPEC_ANSWER = 4 * 1024 * 1024 + 1;
/** safe_client.DEFAULT_TIMEOUT_SECONDS, for an API's operation and a spec. */
const REQUEST_TIMEOUT_MS = 20_000;

/** What the sidecar's MCP requests carry on: the transport's own headers. */
const MCP_HEADERS = new Set(['accept', 'content-type', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id']);
/** What an API's request carries on besides the headers its saved template names. */
const OPERATION_HEADERS = new Set(['accept', 'content-type']);
/** safe_client._RESERVED_HEADERS and its prefixes: never sent, whatever a template says. */
const RESERVED = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'te', 'trailer', 'upgrade', 'expect', 'proxy-authenticate', 'proxy-authorization']);
const RESERVED_PREFIXES = ['x-genflowly-', 'fly-', 'x-service-', 'x-engine-'];
/** safe_client._ROUTING_HEADERS: left out of a request with a key in it. */
const ROUTING = new Set(['cookie', 'forwarded', 'via', 'x-real-ip', 'x-customer-id', 'x-client-app', 'x-runner-id', 'x-identity']);
const ROUTING_PREFIXES = ['proxy-', 'x-forwarded-', 'x-service-', 'x-engine-'];
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
/** keys._KEY_PARAMETER: a query parameter named for a key. */
const KEY_PARAMETER = /^(?:[a-z0-9_.-]*(?:key|token|secret|password|signature)|auth|authorization|app[_.-]?id|sig)$/i;
const PLACEHOLDER = /\{\{\s*(args|credential)\.([A-Za-z0-9_]+)\s*\}\}/g;
const TLS_ERRORS = /^(CERT_|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED|ERR_TLS_|ERR_SSL_|HOSTNAME_MISMATCH)/;
const EVENT_END = /(?:\r\n|\n|\r(?!\n)){2}/g;

class Refusal extends Error {
  constructor(readonly status: number, readonly code: string, readonly params: Record<string, string> = {}) {
    super(code);
  }
}

/** A discovery or a preview the person started on the page: where it goes, taken from their own request. */
export interface Draft {
  partition: string;
  kind: 'mcp' | 'spec';
  url: string;
  headers: Record<string, string>;
  credentialRef: string;
  name: string;
}

/** The drafts the facade made (vaultHalf.ts): each for one call of the page, one partition, two minutes at most. */
export class ConnectorDrafts {
  private readonly drafts = new Map<string, Draft & { until: number }>();

  constructor(private readonly now: () => number = Date.now) {}

  mint(draft: Draft): string {
    this.sweep();
    const id = crypto.randomBytes(18).toString('base64url');
    this.drafts.set(id, { ...draft, until: this.now() + DRAFT_MS });
    return id;
  }

  /** The draft, when it is the partition's and of that kind, and still alive. */
  get(id: string, partition: string, kind: Draft['kind']): Draft | null {
    const draft = this.drafts.get(id);
    if (!draft || draft.until <= this.now() || draft.partition !== partition || draft.kind !== kind) return null;
    return { partition: draft.partition, kind: draft.kind, url: draft.url, headers: draft.headers, credentialRef: draft.credentialRef, name: draft.name };
  }

  revoke(id: string): void {
    this.drafts.delete(id);
  }

  private sweep(): void {
    for (const [id, draft] of this.drafts) if (draft.until <= this.now()) this.drafts.delete(id);
  }
}

/** A coding run's call of one connector (runner/mcp-bridge/host.ts): the run's own question and who asks. */
export interface Ticket {
  partition: string;
  connectorId: string;
  /** The key the run's answers are about: the connector's credentialRef when the run started. */
  credentialRef: string;
  /** The run's answers about the connector's address and that key, asked with purpose `run`. */
  permit: Permit;
  by?: AskedBy;
  signal?: AbortSignal;
}

/** The tickets of the calls coding runs have in flight: minted by the run's MCP host, never by the sidecar. */
export class ConnectorTickets {
  private readonly tickets = new Map<string, Ticket>();

  mint(ticket: Ticket): { value: string; drop(): void } {
    const value = crypto.randomBytes(24).toString('base64url');
    this.tickets.set(value, ticket);
    return { value, drop: () => this.tickets.delete(value) };
  }

  get(value: string, partition: string, connectorId: string): Ticket | null {
    const ticket = this.tickets.get(value);
    return ticket && ticket.partition === partition && ticket.connectorId === connectorId ? ticket : null;
  }
}

export interface ConnectorGatewayDeps {
  items: Pick<ItemSource, 'load' | 'connector'>;
  held: Pick<HeldConnectors, 'holdsKey' | 'key'>;
  keys: Pick<ConnectorKeys, 'read'>;
  addressGate: Pick<ConnectorAddressGate, 'allow'>;
  drafts: ConnectorDrafts;
  tickets: ConnectorTickets;
  remote: RemoteOptions;
  /** Whether the app works for the partition at this moment: This Mac's own, or that of the account in use. */
  inUse(partition: string): boolean;
  /** Hears every key value read, for the logs' scrub list. */
  kept(value: string): void;
  /** A call began; the function returned says it ended (the supervisor's idle watchdog). */
  busy?(): () => void;
  log(event: string, fields?: LogFields): void;
}

type Route =
  | { draft: false; id: string; kind: 'check' | 'mcp' }
  | { draft: false; id: string; kind: 'op'; operation: string; path: string }
  | { draft: true; id: string; kind: 'check' | 'mcp' | 'spec' };

/** `/connector/{id}/check|mcp|op/{name}/<path>` and `/connector-draft/{id}/check|mcp|spec`; null for any other. */
export function connectorRoute(pathname: string): Route | null {
  const saved = /^\/connector\/([^/]+)\/(check|mcp)$/.exec(pathname);
  const op = /^\/connector\/([^/]+)\/op\/([^/]+)(\/.*)?$/.exec(pathname);
  const draft = /^\/connector-draft\/([^/]+)\/(check|mcp|spec)$/.exec(pathname);
  try {
    if (saved) return { draft: false, id: decodeURIComponent(saved[1]), kind: saved[2] as 'check' | 'mcp' };
    if (op) return { draft: false, id: decodeURIComponent(op[1]), kind: 'op', operation: decodeURIComponent(op[2]), path: op[3] ?? '' };
    if (draft) return { draft: true, id: decodeURIComponent(draft[1]), kind: draft[2] as 'check' | 'mcp' | 'spec' };
  } catch {
    return null;
  }
  return null;
}

/** A saved operation as the cloud's HttpTool reads its record. */
interface Operation {
  method: string;
  origin: string;
  pathTemplate: string;
  urlQuery: string;
  headers: Record<string, string>;
  query: Record<string, unknown>;
}

const asObject = (value: unknown): Record<string, unknown> | null => {
  let parsed = value;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return null;
    }
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
};

function operationOf(connector: StoredConnector, name: string): Operation | null {
  const row = connector.operations.map((op) => op as Record<string, unknown> | null).find((op) => op && op.name === name);
  const request = row && asObject(row.request);
  const url = request && typeof request.url === 'string' ? request.url : '';
  const match = /^(https:\/\/[^/?#{}]+)([^?#]*)(?:\?([^#]*))?/.exec(url);
  // An origin one URL reader would take for another server is no operation's (origins.ts).
  if (!request || !match || operationOrigins([row]).length !== 1) return null;
  const headers = asObject(request.headers) ?? {};
  return {
    method: (typeof request.method === 'string' && request.method ? request.method : 'GET').toUpperCase(),
    origin: new URL(match[1]).origin,
    pathTemplate: match[2],
    urlQuery: match[3] ?? '',
    headers: Object.fromEntries(Object.entries(headers).filter(([, v]) => typeof v === 'string')) as Record<string, string>,
    query: asObject(request.query) ?? {},
  };
}

const credentialsIn = (template: unknown): Set<string> =>
  new Set(typeof template === 'string' ? [...template.matchAll(PLACEHOLDER)].filter((m) => m[1] === 'credential').map((m) => m[2]) : []);

/** Whether `path`, as the engine rendered it, is the saved template's: each placeholder one percent-encoded piece of one segment, no dot segment. */
/** The longest path a rendered operation may have: the engine renders none near it, and a longer one is refused unread. */
const MAX_PATH_CHARS = 8_192;

/** WHATWG's path percent-encode set (C0 controls, space, " # < > ? ` { } and everything past ~): a literal of the template as the path carries it. */
function encodedLike(literal: string): string {
  let out = '';
  for (const char of literal) {
    const code = char.codePointAt(0)!;
    out += code <= 0x20 || code > 0x7e || '"#<>?`{}'.includes(char)
      ? [...new TextEncoder().encode(char)].map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, '0')}`).join('')
      : char;
  }
  return out;
}

/**
 * Whether `segment` is `pieces` with anything but `/ ? #` between each two of them: a glob with `*` only,
 * matched left to right in O(length × pieces), never backtracking (UA-962: a crafted template and path
 * must not hold Electron's main thread).
 */
function segmentMatches(pieces: readonly string[], segment: string): boolean {
  if (pieces.length === 1) return segment === pieces[0];
  const first = pieces[0];
  const last = pieces[pieces.length - 1];
  if (segment.length < first.length + last.length || !segment.startsWith(first) || !segment.endsWith(last)) return false;
  let at = first.length;
  const end = segment.length - last.length;
  for (const piece of pieces.slice(1, -1)) {
    const found = segment.indexOf(piece, at);
    if (found < 0 || found + piece.length > end) return false;
    at = found + piece.length;
  }
  return true;
}

export function pathMatches(template: string, path: string): boolean {
  if (path.length > MAX_PATH_CHARS || /[?#\\]/.test(path) || path.split('/').some((segment) => /^(?:\.|%2e){1,2}$/i.test(segment))) return false;
  if (template === '' && path === '/') return true;
  // Each placeholder stands for what one segment's part may be: nothing with / ? # in it, so the segments line up one to one.
  const literals = template.split(PLACEHOLDER).filter((_piece, i) => i % 3 === 0).map(encodedLike);
  const segments = path.split('/');
  const templateSegments: string[][] = [[]];
  literals.forEach((literal, i) => {
    const parts = literal.split('/');
    if (i > 0) {
      const current = templateSegments[templateSegments.length - 1];
      current.push(parts[0]);
    } else {
      templateSegments[0].push(parts[0]);
    }
    for (const part of parts.slice(1)) templateSegments.push([part]);
  });
  if (templateSegments.length !== segments.length) return false;
  return templateSegments.every((pieces, i) => segmentMatches(pieces, segments[i]));
}

const lower = (name: string) => name.toLowerCase();
const reserved = (name: string) => RESERVED.has(lower(name)) || RESERVED_PREFIXES.some((p) => lower(name).startsWith(p));
const routing = (name: string) => ROUTING.has(lower(name)) || ROUTING_PREFIXES.some((p) => lower(name).startsWith(p));

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_REQUEST_BYTES) {
        reject(new Refusal(413, CONNECTOR_GATEWAY_CODES.TOO_LARGE));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** What the call is for, once found. */
interface Subject {
  route: 'connector' | 'draft';
  kind: 'mcp' | 'openapi' | 'spec';
  partition: string;
  connectorId: string | null;
  name: string;
  url: string;
  headers: Record<string, string>;
  credentialRef: string;
  connector: StoredConnector | null;
}

interface Upstream {
  method: string;
  url: URL;
  server: CheckedServer;
  headers: Record<string, string>;
  body: Buffer | null;
  /** The most of an answer read, decoded (pinnedFetch): of an event stream, of one event. */
  maxBytes: number;
  /** The most of an answer that isn't an event stream the sidecar gets; past it, it is cut. */
  cap: number;
  timeoutMs: number;
}

export class ConnectorGateway {
  constructor(private readonly deps: ConnectorGatewayDeps) {}

  async handle(req: http.IncomingMessage, res: http.ServerResponse, partition: string, route: Route, search: string): Promise<void> {
    const started = Date.now();
    const method = req.method ?? 'GET';
    let fields: { route: Subject['route']; kind: Subject['kind'] | 'unknown' } = { route: route.draft ? 'draft' : 'connector', kind: 'unknown' };
    const ended = this.deps.busy?.();
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      ended?.();
    };
    res.once('close', finish);
    const left = new AbortController();
    res.once('close', () => { if (!res.writableFinished) left.abort(); });
    try {
      const subject = await this.subject(partition, route);
      fields = { route: subject.route, kind: subject.kind };
      // A run's answers hold for the key they were given about. When the saved connector names another key now, the
      // question is asked again, about the key this call would send (the key and the answer come from one copy).
      const minted = route.draft ? null : this.ticket(req, partition, subject.connectorId!);
      const ticket = minted && minted.credentialRef === subject.credentialRef ? minted : null;
      const by = ticket?.by ?? this.agent(req);
      const purpose: AddressPurpose = route.draft ? 'connect' : ticket ? 'run' : 'agent';
      const signal = ticket?.signal ? AbortSignal.any([ticket.signal, left.signal]) : left.signal;
      this.inUse(partition);
      const key = await this.key(subject);
      const secrets = Object.entries(key?.credentials ?? {});
      for (const [, value] of secrets) this.deps.kept(value);
      const found = byteNeedles(needles(secrets.map(([name, value]) => ({ value, replacement: marker(name) }))));
      const permit = this.permit(subject, purpose, ticket, by, signal);
      if (route.kind === 'check') {
        req.resume();
        if (subject.kind !== 'mcp') throw new Refusal(404, CONNECTOR_GATEWAY_CODES.ROUTE_UNKNOWN);
        await this.checked(subject.url, permit);
        this.ready(partition, key, signal);
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end('{}');
        this.deps.log('connector gateway', { ...fields, method, status: 200, ms: Date.now() - started, check: true });
        return;
      }
      const upstream = route.kind === 'op'
        ? await this.operation(req, subject, route, search, key, permit)
        : route.kind === 'spec' ? await this.spec(req, subject, search) : await this.mcp(req, subject, search, key, permit);
      this.ready(partition, key, signal);
      if (res.destroyed) return;
      await this.send(res, upstream, found, { ...fields, method }, started, left.signal);
    } catch (error) {
      req.resume();
      this.refuse(res, error, { ...fields, method }, started);
    } finally {
      if (res.writableFinished || res.destroyed) finish();
    }
  }

  /** The connector or draft the route names, for the partition the request is made for, never one of another. */
  private async subject(partition: string, route: Route): Promise<Subject> {
    if (route.draft) {
      const kind = route.kind === 'spec' ? 'spec' : 'mcp';
      const draft = this.deps.drafts.get(route.id, partition, kind);
      if (!draft) throw new Refusal(404, CONNECTOR_GATEWAY_CODES.DRAFT_UNKNOWN);
      return { route: 'draft', kind, partition, connectorId: null, name: draft.name, url: draft.url, headers: draft.headers, credentialRef: draft.credentialRef, connector: null };
    }
    await this.deps.items.load(partition);
    const connector = this.deps.items.connector(partition, route.id);
    const kind = route.kind === 'op' ? 'openapi' : 'mcp';
    if (!connector || connector.accountId !== partition || (route.kind !== 'check' && connector.kind !== kind)) throw new Refusal(404, CONNECTOR_GATEWAY_CODES.NOT_FOUND);
    return { route: 'connector', kind: connector.kind, partition, connectorId: connector.id, name: connector.label, url: connector.ref, headers: connector.headers, credentialRef: connector.credentialRef, connector };
  }

  private ticket(req: http.IncomingMessage, partition: string, connectorId: string): Ticket | null {
    const value = req.headers[TICKET_HEADER];
    return typeof value === 'string' && value ? this.deps.tickets.get(value, partition, connectorId) : null;
  }

  private agent(req: http.IncomingMessage): AskedBy | undefined {
    const value = req.headers[AGENT_HEADER];
    if (typeof value !== 'string' || !value) return undefined;
    try {
      const agentName = decodeURIComponent(value).slice(0, 200);
      return agentName ? { agentName, stepName: null } : undefined;
    } catch {
      return undefined;
    }
  }

  private inUse(partition: string): void {
    if (!this.deps.inUse(partition)) throw new Refusal(403, CONNECTOR_GATEWAY_CODES.ACCOUNT_NOT_IN_USE);
  }

  /** The partition's key the connector names, read now; null for one that needs none. */
  private async key(subject: Subject): Promise<HeldKey | null> {
    if (!subject.credentialRef) return null;
    const key = subject.connector
      ? (this.deps.held.holdsKey(subject.connector) ? await this.deps.held.key(subject.connector) : null)
      : await this.deps.keys.read(subject.partition, subject.credentialRef);
    if (!key || !Object.keys(key.credentials).length) throw new Refusal(403, CONNECTOR_GATEWAY_CODES.KEY_NOT_ON_MAC);
    return key;
  }

  /** Just before anything is sent: the account is still the one in use and the key the one read. */
  private ready(partition: string, key: HeldKey | null, signal: AbortSignal): void {
    if (signal.aborted) throw new Refusal(499, CONNECTOR_GATEWAY_CODES.UNREACHABLE);
    this.inUse(partition);
    if (key && !key.unchanged()) throw new Refusal(403, CONNECTOR_GATEWAY_CODES.KEY_NOT_ON_MAC);
  }

  /** Whether the person allows the address and the key there: a run's own question, a Chat agent's, or the person adding it. */
  private permit(subject: Subject, purpose: AddressPurpose, ticket: Ticket | null, by: AskedBy | undefined, signal: AbortSignal): Permit {
    if (ticket) return ticket.permit;
    return async (server: FoundServer) => {
      const denied: { until?: Date } = {};
      const allowed = await this.deps.addressGate.allow(
        { ...server, partition: subject.partition, connectorId: subject.connectorId, name: subject.name, credentialRef: subject.credentialRef }, purpose,
        { signal, ...(by && { by }), refused: (refused) => { if (refused.why === 'denied') denied.until = refused.until; } },
      );
      if (denied.until) {
        const params = { address: server.origin, until: denied.until.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }) };
        throw new ConnectorCallError(server.isPublic ? KEY_DENIED : ADDRESS_DENIED, params);
      }
      return allowed;
    };
  }

  private async checked(url: string, permit: Permit): Promise<CheckedServer> {
    return checkServer(url, permit, this.deps.remote);
  }

  /** An address an API or a spec goes to: public only, as in the cloud (an API is never reached on a private network). */
  private async publicOnly(origin: string, permit: Permit | null): Promise<CheckedServer> {
    const { hostname } = checkServerUrl(origin, this.deps.remote.allowLoopbackHttp);
    if (isInternalName(hostname.replace(/^\[|\]$/g, ''))) throw new ConnectorCallError('UNSAFE_REQUEST_HOST_NOT_PUBLIC', { host: hostname });
    try {
      return await checkServer(origin, async (server) => (server.isPublic ? (permit ? permit(server) : true) : false), this.deps.remote);
    } catch (error) {
      if (error instanceof ConnectorCallError && error.code === ADDRESS_NOT_ALLOWED) throw new ConnectorCallError('UNSAFE_REQUEST_HOST_NOT_PUBLIC', { host: new URL(origin).hostname });
      throw error;
    }
  }

  private async mcp(req: http.IncomingMessage, subject: Subject, search: string, key: HeldKey | null, permit: Permit): Promise<Upstream> {
    if (search) throw new Refusal(404, CONNECTOR_GATEWAY_CODES.ROUTE_UNKNOWN);
    const method = req.method ?? 'GET';
    if (!['POST', 'GET', 'DELETE'].includes(method)) throw new Refusal(405, CONNECTOR_GATEWAY_CODES.ROUTE_UNKNOWN);
    const server = await this.checked(subject.url, permit);
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) if (MCP_HEADERS.has(name) && typeof value === 'string') headers[name] = value;
    for (const [name, value] of Object.entries(renderHeaders(subject.headers, key?.credentials ?? {}))) if (!reserved(name) && !(key && routing(name))) headers[lower(name)] = value;
    const body = await readBody(req);
    return { method, url: server.url, server, headers, body, maxBytes: MAX_ANSWER_BYTES, cap: MAX_ANSWER_BYTES, timeoutMs: this.deps.remote.timeoutMs ?? MCP_TIMEOUT_MS };
  }

  private async spec(req: http.IncomingMessage, subject: Subject, search: string): Promise<Upstream> {
    req.resume();
    if (search || req.method !== 'GET') throw new Refusal(404, CONNECTOR_GATEWAY_CODES.ROUTE_UNKNOWN);
    const server = await this.publicOnly(subject.url, null);
    return {
      method: 'GET', url: server.url, server, headers: { accept: 'application/json, application/yaml, text/yaml, */*' },
      body: null, maxBytes: MAX_ANSWER_BYTES, cap: MAX_SPEC_ANSWER, timeoutMs: this.deps.remote.timeoutMs ?? REQUEST_TIMEOUT_MS,
    };
  }

  /** An API operation: the saved method, origin and path template; a marker only where the saved template puts that credential. */
  private async operation(req: http.IncomingMessage, subject: Subject, route: Extract<Route, { kind: 'op' }>, search: string, key: HeldKey | null, permit: Permit): Promise<Upstream> {
    const operation = operationOf(subject.connector!, route.operation);
    if (!operation) throw new Refusal(404, CONNECTOR_GATEWAY_CODES.NOT_FOUND);
    if ((req.method ?? 'GET') !== operation.method || !pathMatches(operation.pathTemplate, route.path || '')) {
      req.resume();
      throw new Refusal(404, CONNECTOR_GATEWAY_CODES.ROUTE_UNKNOWN);
    }
    const body = await readBody(req);
    const credentials = key?.credentials ?? {};
    const placed = (allowed: Set<string>, text: string): string => text.replace(MARKER, (_m, name: string) => {
      if (!allowed.has(name)) throw new Refusal(403, CONNECTOR_GATEWAY_CODES.KEY_PLACE, { placeholder: `{{credential.${name}}}` });
      if (!Object.prototype.hasOwnProperty.call(credentials, name)) throw new ConnectorCallError('TEMPLATE_CREDENTIAL_MISSING', { name: `credential.${name}` });
      return credentials[name];
    });
    const nowhere = new Set<string>();
    if (hasMarker(route.path) || hasMarker(decodeURIComponentSafe(route.path)) || hasMarker(body.toString('latin1'))) placed(nowhere, `${route.path}${body.toString('latin1')}`);
    const templateHeaders = new Map(Object.entries(operation.headers).map(([name, value]) => [lower(name), credentialsIn(value)]));
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (typeof value !== 'string') continue;
      const allowed = templateHeaders.get(name);
      if (allowed) headers[name] = placed(allowed, value);
      else if (hasMarker(value)) placed(nowhere, value);
      else if (OPERATION_HEADERS.has(name)) headers[name] = value;
    }
    for (const name of Object.keys(headers)) if (reserved(name) || (key && routing(name))) delete headers[name];
    const queryKeys = new Map<string, Set<string>>();
    for (const [name, template] of Object.entries(operation.query)) if (KEY_PARAMETER.test(name)) queryKeys.set(name, credentialsIn(template));
    for (const pair of operation.urlQuery.split('&')) {
      const [name, value = ''] = pair.split('=');
      if (name && KEY_PARAMETER.test(name) && !/[;#]/.test(value)) queryKeys.set(name, new Set([...(queryKeys.get(name) ?? []), ...credentialsIn(value)]));
    }
    // The query goes on as the engine wrote it, but for each marker in a value of a parameter named for its credential.
    const query = search.replace(/^\?/, '').split('&').filter(Boolean).map((pair) => {
      const at = pair.indexOf('=');
      const [name, value] = at < 0 ? [pair, ''] : [pair.slice(0, at), pair.slice(at + 1)];
      if (hasMarker(name)) placed(nowhere, name);
      if (!hasMarker(value)) return pair;
      const allowed = queryKeys.get(decodeURIComponentSafe(name.replace(/\+/g, ' '))) ?? nowhere;
      return `${name}=${value.replace(MARKER, (found) => encodeURIComponent(placed(allowed, found)))}`;
    });
    const server = await this.publicOnly(operation.origin, permit);
    const url = new URL(operation.origin);
    url.pathname = route.path || '/';
    url.search = query.length ? `?${query.join('&')}` : '';
    if (url.origin !== operation.origin) throw new Refusal(403, CONNECTOR_GATEWAY_CODES.ROUTE_UNKNOWN);
    return { method: operation.method, url, server, headers, body, maxBytes: MAX_ANSWER_BYTES, cap: MAX_OPERATION_ANSWER, timeoutMs: this.deps.remote.timeoutMs ?? REQUEST_TIMEOUT_MS };
  }

  /**
   * The request over pinnedFetch: to the checked addresses alone, its answer begun within the time
   * limit, no redirect followed, no protocol change. The answer with every key replaced by its
   * marker: an event stream event by event as it comes, anything else whole up to its cap.
   */
  private async send(res: http.ServerResponse, upstream: Upstream, found: readonly ByteNeedle[], fields: LogFields, started: number, signal: AbortSignal): Promise<void> {
    const sent = upstream.body?.length ?? 0;
    let received = 0;
    const log = (status: number, code?: string) => this.deps.log('connector gateway', { ...fields, status, ms: Date.now() - started, sent, received, ...(code && { code }) });
    const fetch = pinnedFetch(upstream.server, {
      ca: this.deps.remote.ca, dial: this.deps.remote.dial, userAgent: this.deps.remote.userAgent, answerWithinMs: upstream.timeoutMs, maxBytes: upstream.maxBytes,
    });
    let answer: Response;
    try {
      answer = await fetch(upstream.url, { method: upstream.method, headers: upstream.headers, ...(upstream.body?.length && { body: new Uint8Array(upstream.body) as unknown as BodyInit }), signal });
    } catch (error) {
      const code = TLS_ERRORS.test(String((error as NodeJS.ErrnoException).code ?? '')) ? CONNECTOR_GATEWAY_CODES.TLS : CONNECTOR_GATEWAY_CODES.UNREACHABLE;
      this.refuse(res, new Refusal(502, code), fields, started);
      return;
    }
    const out = this.answerHeaders(answer.headers, found);
    const events = answer.status >= 200 && answer.status < 300 && /^\s*text\/event-stream\b/i.test(answer.headers.get('content-type') ?? '');
    const reader = answer.body?.getReader();
    res.once('close', () => { if (!res.writableFinished) void reader?.cancel().catch(() => undefined); });
    try {
      if (events) {
        res.writeHead(answer.status, out);
        res.flushHeaders();
        let pending = Buffer.alloc(0);
        for (let next = await reader!.read(); !next.done; next = await reader!.read()) {
          received += next.value.length;
          pending = Buffer.concat([pending, next.value]);
          let last = 0;
          for (const end of pending.toString('latin1').matchAll(EVENT_END)) last = end.index + end[0].length;
          if (!last) continue;
          res.write(withoutBytes(pending.subarray(0, last), found));
          pending = pending.subarray(last);
        }
        res.end(pending.length ? withoutBytes(pending, found) : undefined);
        log(answer.status);
        return;
      }
      const chunks: Buffer[] = [];
      let cut = false;
      for (let next = reader ? await reader.read() : { done: true as const, value: undefined }; !next.done; next = await reader!.read()) {
        received += next.value.length;
        const room = upstream.cap - (received - next.value.length);
        if (next.value.length >= room) {
          chunks.push(Buffer.from(next.value.subarray(0, Math.max(0, room))));
          cut = received > upstream.cap;
          if (cut) {
            await reader!.cancel().catch(() => undefined);
            break;
          }
          continue;
        }
        chunks.push(Buffer.from(next.value));
      }
      res.writeHead(answer.status, out);
      res.end(withoutBytes(Buffer.concat(chunks), found, cut));
      log(answer.status);
    } catch {
      if (!res.headersSent) this.refuse(res, new Refusal(502, CONNECTOR_GATEWAY_CODES.UNREACHABLE), fields, started);
      else {
        res.destroy();
        log(answer.status, CONNECTOR_GATEWAY_CODES.UNREACHABLE);
      }
    }
  }

  /** The answer's headers the sidecar gets: no connection's own, no cookie, none of ours, every key replaced. */
  private answerHeaders(headers: Headers, found: readonly ByteNeedle[]): Record<string, string> {
    const out: Record<string, string> = {};
    headers.forEach((value, name) => {
      const l = lower(name);
      if (HOP_BY_HOP.has(l) || l === 'set-cookie' || l.startsWith('x-engine-') || l === 'content-length' || l === 'content-encoding') return;
      out[l] = withoutBytes(Buffer.from(value, 'latin1'), found).toString('latin1');
    });
    return out;
  }

  private refuse(res: http.ServerResponse, error: unknown, fields: LogFields, started: number): void {
    const refusal = error instanceof Refusal ? error
      : error instanceof ConnectorCallError ? new Refusal(error.code.startsWith('TEMPLATE_') ? 400 : 403, error.code, error.params)
        : new Refusal(502, CONNECTOR_GATEWAY_CODES.UNREACHABLE);
    this.deps.log('connector gateway refused', { ...fields, status: refusal.status, code: refusal.code, ms: Date.now() - started });
    if (res.headersSent || res.destroyed) {
      res.destroy();
      return;
    }
    res.writeHead(refusal.status, { 'content-type': 'application/json', 'cache-control': 'no-store', [REFUSED_HEADER]: refusal.code });
    res.end(JSON.stringify({ error: refusal.code, code: refusal.code, params: refusal.params }));
  }
}

function decodeURIComponentSafe(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}
