import type http from 'http';
import type net from 'net';
import type { LogFields } from '../runner/log';
import type { WrappedKeyItem, WrappedKeysPort } from './deviceKeys';
import { isWrappedBlob } from './deviceKeys';
import type { AskedBy } from '../runner/mcp-bridge/questions';
import type { VendorKeyNamespace } from '../runner/secrets';
import { isVendorKeyUploadItem, type VendorKeyUploadItem, type VendorKeyUploadOutcome } from '../sync/vendorKeyUpload';
import type { CloudGateway } from './cloud';
import { type ConnectorGateway, connectorRoute } from './connectorGateway';
import { GATEWAY_CODES } from './contract';
import type { VendorGateway } from './gateway';
import type { HostSocket } from './supervisor';
import { authedServer, closeServer, listenOn, requestPartition } from './unixHttp';

/** One event of a coding job's record, numbered from 1. */
export interface PortJobEvent {
  seq: number;
  event: unknown;
}

/** How a job's stream ends: finished with the result `/finish` took, or failed or stopped with a code. */
export type PortJobEnd =
  | { status: 'finished'; result: Record<string, unknown> }
  | { status: 'failed' | 'stopped'; code: string; params: Record<string, string> };

/** A question the job's CLI asked that is still open, as the runner posted it. */
export interface PortJobQuestion {
  requestId: string;
  request: unknown;
}

/** The coding port (P-UA-43): coding steps of the sidecar's graph run through Electron's runner and adapters. */
export interface CodingPort {
  /** Queues the job for the job loop; its id, or a refusal code. */
  start(partition: string, body: unknown): { jobId: string } | { status: number; code: string } | Promise<{ jobId: string } | { status: number; code: string }>;
  /** The job's record and diff, or null when the partition has no such job. */
  get(partition: string, jobId: string): { record: unknown; diff: string } | null;
  /** The job's events from `fromSeq`, null when there is no such job. */
  events(partition: string, jobId: string, fromSeq: number): PortJobEvent[] | null;
  /** How the job ended, or null while it runs. */
  ended(partition: string, jobId: string): PortJobEnd | null;
  /** The job's questions still open, oldest first. */
  questions(partition: string, jobId: string): PortJobQuestion[];
  /** Hears that the job has something new (events, a question, its end); the function returned stops listening. */
  watch(jobId: string, listener: () => void): () => void;
  answer(partition: string, jobId: string, body: unknown): boolean;
  stop(partition: string, jobId: string): boolean;
}

/** An MCP tool call's result as the server gave it: its content blocks, whether it is an error, its structured content. */
export interface McpCallResult {
  content: unknown[];
  isError: boolean;
  structuredContent?: unknown;
}

/** The MCP port: the Mac-run servers the person configured, called through Electron's MCP host. The sidecar has their list and tools itself (UA-831). */
export interface McpPort {
  /** `caller` is aborted once the sidecar no longer waits for the answer; `by` is the agent that calls, when the sidecar names it. */
  call(partition: string, serverId: string, tool: string, args: Record<string, unknown>, from?: { caller?: AbortSignal; by?: AskedBy }): Promise<McpCallResult | null>;
}

/** A vendor key the vault holds for a partition: its namespace and vendor, never its value. */
export interface StoredKeyName {
  namespace: VendorKeyNamespace;
  vendor: string;
}

/**
 * The keys port (UA-615): the page's Settings save a vendor key through the sidecar, which hands the
 * value straight to the vault here and keeps only its name. A staged key is the one being checked
 * with its vendor (the gateway's `x-engine-key-slot: staged`): promoted when the vendor takes it,
 * dropped when it doesn't, so a refused key never replaces a working one.
 */
export interface KeysPort {
  set(namespace: VendorKeyNamespace, partition: string, vendor: string, value: string, staged: boolean): Promise<void>;
  /** The staged key becomes the key; false when nothing was staged. */
  promote(namespace: VendorKeyNamespace, partition: string, vendor: string): Promise<boolean>;
  delete(namespace: VendorKeyNamespace, partition: string, vendor: string, staged: boolean): Promise<void>;
  /** The keys the partition has, staged ones left out. */
  list(partition: string): StoredKeyName[];
}

/**
 * The agents Electron holds for the sidecar (UA-614): the bundled Code agents and the Code agents
 * the Build store keeps, in the CustomerGraphs shape the engine loads: the record (with its
 * `customerId`, `System` for a bundled one) and its nodes.
 */
export interface AgentsPort {
  get(partition: string, graphId: string): { graph: Record<string, unknown>; nodes: unknown[] } | null;
}

export interface EngineHostOptions {
  gateway: VendorGateway;
  /** `/connector/…` and `/connector-draft/…`: a connector's call with its key added (UA-962); without it those routes answer 404. */
  connectorGateway?: Pick<ConnectorGateway, 'handle'>;
  /** `GET /host/connector-keys`: the partition's connector keys the vault holds, by name, with the names of their credentials; never a value. */
  connectorKeys?(partition: string): Promise<Record<string, string[]>>;
  coding: CodingPort;
  mcp: McpPort;
  /** `/host/keys…`; without it those routes answer 404. */
  keys?: KeysPort;
  /** `POST /host/keys/wrapped`: keys the cloud encrypted for this Mac's device key (UA-634); without it the route answers 404. */
  wrappedKeys?: WrappedKeysPort;
  /** `POST /host/keys/upload`: the named keys of the partition, read from the vault, sealed and saved in the cloud (UA-634, keys up); without it the route answers 404. */
  uploadKeys?(partition: string, items: VendorKeyUploadItem[]): Promise<VendorKeyUploadOutcome>;
  /** `POST /host/keys/not-taken`: the cloud has later keys of these vendors than the partition's own, by their labels, and can't hand them over: the person is to be told; without it the route answers 404. */
  keysNotTaken?(partition: string, names: string[]): void;
  agents?: AgentsPort;
  /** `/cloud/*`: the sidecar's sync calls to our API and its files to and from our bucket (UA-829); without it those routes answer 404. */
  cloud?: Pick<CloudGateway, 'handle'>;
  /** `POST /host/sync-status`: the sync client's status, whenever it changed (UA-630). */
  syncStatus?(status: Record<string, unknown>): void;
  /** `POST /host/sync-keys`: a sync run moved the settings; what it leaves for the vault (`{account, removedKeys, removedServers, snapshot}`), and the connector keys to upload. */
  syncKeys?(body: Record<string, unknown>): void;
  /** `POST /host/mac-keys` `{servers: [{id, secretNames}]}`: of those Mac-run servers, the ids this Mac's vault holds every secret of (the sync's `macKeys`). */
  macKeys?(partition: string, servers: { id: string; secretNames: string[] }[]): Promise<string[]>;
  /** `POST /host/run-active`: a run of the sidecar's started or ended (the supervisor's powerSaveBlocker). */
  runActive(active: boolean): void;
  /** `POST /host/crash-report`: an envelope the sidecar's crash reporting made, for the app's reporter to send on or drop. */
  crashReport?(envelope: string): void;
  /** Whether a partition is one this Mac has: `local`, or an account the Build store knows. Any other is refused. */
  knownPartition(partition: string): boolean;
  log(event: string, fields?: LogFields): void;
}

const MAX_BODY = 4 * 1024 * 1024;
const MAX_CRASH_REPORT = 1_000_000;
const MAX_KEY_LENGTH = 16 * 1024;
const KEY_NAMESPACES: ReadonlySet<string> = new Set<VendorKeyNamespace>(['llm', 'embedding', 'vectordb', 'search']);
const KEY_VENDOR = /^[a-z0-9_]{1,40}$/;
const MAX_WRAPPED_KEYS = 200;
const MAX_UPLOADED_KEYS = 50;
const CLOUD_VENDOR = /^[A-Za-z0-9_.-]{1,64}$/;
/** How a key's vendor is named to the person (hosts/mac/sync/keys.py label). */
const KEY_LABEL = /^[A-Za-z0-9 _.()-]{1,64}$/;

function send(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function refuse(res: http.ServerResponse, status: number, code: string): void {
  send(res, status, { error: code, code });
}

function readText(req: http.IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function readJson(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error('too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(text ? JSON.parse(text) : null);
      } catch {
        resolve(undefined);
      }
    });
    req.on('error', reject);
  });
}

/** `/vendor/<vendor>/<rest>`: the vendor and the rest, still as sent. */
/** One key as the sidecar hands it over: a known namespace and vault name, a cloud vendor, a blob of the right shape. */
function isWrappedKeyItem(value: unknown): value is WrappedKeyItem {
  const item = value as WrappedKeyItem | null;
  return !!item && typeof item === 'object' && typeof item.kind === 'string' && !!item.kind && typeof item.vendor === 'string' && CLOUD_VENDOR.test(item.vendor)
    && KEY_NAMESPACES.has(item.namespace) && KEY_VENDOR.test(item.name) && isWrappedBlob(item.blob)
    && typeof item.updatedAt === 'string' && typeof item.setOn === 'string'
    && (item.label === undefined || typeof item.label === 'string')
    && (item.localUpdatedAt === undefined || item.localUpdatedAt === null || typeof item.localUpdatedAt === 'string')
    && (item.localEndpoint === undefined || item.localEndpoint === null || typeof item.localEndpoint === 'string')
    && (item.setHere === undefined || typeof item.setHere === 'boolean');
}

export function vendorRoute(pathname: string): { vendor: string; rest: string } | null {
  const match = /^\/vendor\/([^/]+)(?:\/(.*))?$/.exec(pathname);
  if (!match) return null;
  let vendor: string;
  try {
    vendor = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  return { vendor, rest: match[2] ?? '' };
}

/**
 * Electron's side of the host socket (UA-606, UA-607): one authenticated server per launch, with the
 * launch's token. It answers the vendor gateway (`/vendor/*`, WebSocket upgrades included), the coding
 * port (`/coding/jobs…`), the MCP port for Mac-run servers (`/mcp/servers/<id>/call`), the connector gateway
 * (`/connector/…`, `/connector-draft/…`, `/host/connector-keys`), the keys port (`/host/keys…`, values in only:
 * a key never leaves this process), our API for the sync (`/cloud/…`, the account's token added here),
 * the agents Electron holds (`/agents/<id>`), `/host/run-active` and `/host/crash-report`.
 */
export class EngineHost implements HostSocket {
  private server: http.Server | null = null;

  constructor(private readonly options: EngineHostOptions) {}

  async start(socketPath: string, token: string): Promise<void> {
    await this.stop();
    const server = authedServer({
      token,
      onRequest: (req, res) => this.request(req, res),
      onUpgrade: (req, socket, head) => this.upgrade(req, socket, head),
      onRefused: ({ method, reason }) => this.options.log('engine host refused', { method, reason }),
    });
    await listenOn(server, socketPath);
    this.server = server;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (server) await closeServer(server);
  }

  private async request(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://host');
    const method = req.method ?? 'GET';
    // The partition the sidecar acts for, required on every vendor, coding and MCP call: a run's own
    // account, whoever the app is by the time the call is made (contract v2).
    const partition = requestPartition(req);
    const scoped = url.pathname.startsWith('/vendor/') || url.pathname.startsWith('/coding/') || url.pathname.startsWith('/mcp/') || url.pathname.startsWith('/host/keys') || url.pathname.startsWith('/agents/')
      || url.pathname.startsWith('/cloud/') || url.pathname === '/host/sync-keys' || url.pathname === '/host/mac-keys'
      || url.pathname.startsWith('/connector/') || url.pathname.startsWith('/connector-draft/') || url.pathname === '/host/connector-keys';
    if (scoped && !partition) {
      req.resume();
      return refuse(res, 400, GATEWAY_CODES.PARTITION_REQUIRED);
    }
    if (scoped && !this.options.knownPartition(partition!)) {
      req.resume();
      return refuse(res, 403, GATEWAY_CODES.PARTITION_UNKNOWN);
    }
    const vendor = vendorRoute(url.pathname);
    if (vendor) return this.options.gateway.handle(req, res, partition!, vendor.vendor, vendor.rest, url.search);
    const connector = connectorRoute(url.pathname);
    if (connector && this.options.connectorGateway) return this.options.connectorGateway.handle(req, res, partition!, connector, url.search);
    if (url.pathname === '/host/connector-keys' && method === 'GET' && this.options.connectorKeys) {
      req.resume();
      return send(res, 200, { keys: await this.options.connectorKeys(partition!) });
    }
    if (url.pathname === '/host/run-active' && method === 'POST') {
      const body = await readJson(req).catch(() => undefined);
      const active = (body as { active?: unknown } | null)?.active;
      if (typeof active !== 'boolean') return refuse(res, 400, 'INVALID_INPUT');
      this.options.runActive(active);
      return send(res, 200, { active });
    }
    if (url.pathname === '/host/crash-report' && method === 'POST') {
      const envelope = await readText(req, MAX_CRASH_REPORT).catch(() => null);
      if (envelope === null) return refuse(res, 413, 'INVALID_INPUT');
      this.options.crashReport?.(envelope);
      return send(res, 202, {});
    }
    if (partition && url.pathname.startsWith('/cloud/') && this.options.cloud) {
      return this.options.cloud.handle(req, res, partition, url.pathname.slice('/cloud'.length), url.search);
    }
    if (url.pathname === '/host/sync-status' && method === 'POST') {
      const body = await readJson(req).catch(() => undefined);
      if (!body || typeof body !== 'object' || Array.isArray(body)) return refuse(res, 400, 'INVALID_INPUT');
      this.options.syncStatus?.(body as Record<string, unknown>);
      return send(res, 200, {});
    }
    if (partition && url.pathname === '/host/sync-keys' && method === 'POST') {
      const body = await readJson(req).catch(() => undefined);
      if (!body || typeof body !== 'object' || Array.isArray(body)) return refuse(res, 400, 'INVALID_INPUT');
      this.options.syncKeys?.({ ...(body as Record<string, unknown>), account: partition });
      return send(res, 200, {});
    }
    if (partition && url.pathname === '/host/mac-keys' && method === 'POST') {
      const body = await readJson(req).catch(() => undefined) as { servers?: unknown } | null | undefined;
      const servers = Array.isArray(body?.servers) ? body!.servers.filter((s): s is { id: string; secretNames: string[] } =>
        !!s && typeof s === 'object' && typeof (s as { id?: unknown }).id === 'string' && Array.isArray((s as { secretNames?: unknown }).secretNames)
        && ((s as { secretNames: unknown[] }).secretNames).every((n) => typeof n === 'string')) : null;
      if (!servers) return refuse(res, 400, 'INVALID_INPUT');
      const held = this.options.macKeys ? await this.options.macKeys(partition, servers) : [];
      return send(res, 200, { held });
    }
    if (partition && (url.pathname === '/host/keys' || url.pathname.startsWith('/host/keys/'))) return this.keys(req, res, url, method, partition);
    if (partition && url.pathname.startsWith('/coding/jobs')) return this.coding(req, res, url, method, partition);
    if (partition && url.pathname.startsWith('/mcp/')) return this.mcp(req, res, url, method, partition);
    const agent = /^\/agents\/([^/]+)$/.exec(url.pathname);
    if (partition && agent && method === 'GET' && this.options.agents) {
      req.resume();
      let graphId: string;
      try {
        graphId = decodeURIComponent(agent[1]);
      } catch {
        return refuse(res, 400, 'INVALID_INPUT');
      }
      const found = this.options.agents.get(partition, graphId);
      return found ? send(res, 200, found) : refuse(res, 404, 'AGENT_NOT_FOUND');
    }
    req.resume();
    refuse(res, 404, 'NOT_FOUND');
  }

  private async upgrade(req: http.IncomingMessage, socket: net.Socket, head: Buffer): Promise<void> {
    socket.on('error', () => socket.destroy());
    const url = new URL(req.url ?? '/', 'http://host');
    const vendor = vendorRoute(url.pathname);
    const partition = requestPartition(req);
    if (!vendor || !partition || !this.options.knownPartition(partition)) {
      if (socket.writable) socket.end(`HTTP/1.1 ${!vendor ? 404 : !partition ? 400 : 403} Refused\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
      return;
    }
    await this.options.gateway.upgrade(req, socket, head, partition, vendor.vendor, vendor.rest, url.search);
  }

  /**
   * The keys port: `GET /host/keys` lists the partition's key names; `PUT /host/keys/{namespace}/{vendor}`
   * with `{"value", "staged"?}` keeps a value; `POST …/promote` makes the staged one the key;
   * `DELETE …` (with `?staged=1` for the staged one) removes it; `POST /host/keys/wrapped` with
   * `{"keys": [...]}` opens keys the cloud encrypted for this Mac's device key and answers which were
   * taken (`{accepted, kept}`); `POST /host/keys/upload` with `{"keys": [{kind, vendor, namespace,
   * name, ...}]}` seals the named keys for the cloud and saves them there, answering
   * `{uploaded, failed}`; `POST /host/keys/not-taken` with `{"names": [...]}` has the person told that
   * the cloud keeps another key of those vendors. No answer ever carries a value, and the log has the namespace and the
   * vendor only.
   */
  private async keys(req: http.IncomingMessage, res: http.ServerResponse, url: URL, method: string, partition: string): Promise<void> {
    const keys = this.options.keys;
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length === 3 && parts[2] === 'wrapped' && method === 'POST') return this.wrappedKeys(req, res, partition);
    if (parts.length === 3 && parts[2] === 'upload' && method === 'POST') return this.uploadKeys(req, res, partition);
    if (parts.length === 3 && parts[2] === 'not-taken' && method === 'POST') return this.keysNotTaken(req, res, partition);
    if (!keys) {
      req.resume();
      return refuse(res, 404, 'NOT_FOUND');
    }
    if (parts.length === 2 && method === 'GET') {
      req.resume();
      return send(res, 200, { keys: keys.list(partition) });
    }
    const [namespace, vendor] = [parts[2] ?? '', parts[3] ?? ''];
    if (!KEY_NAMESPACES.has(namespace) || !KEY_VENDOR.test(vendor)) {
      req.resume();
      return refuse(res, 400, 'INVALID_INPUT');
    }
    const ns = namespace as VendorKeyNamespace;
    if (parts.length === 4 && method === 'PUT') {
      const body = await readJson(req).catch(() => undefined) as { value?: unknown; staged?: unknown } | null | undefined;
      const value = body?.value;
      if (typeof value !== 'string' || !value.trim() || value.length > MAX_KEY_LENGTH) return refuse(res, 400, 'INVALID_INPUT');
      try {
        await keys.set(ns, partition, vendor, value, body?.staged === true);
      } catch {
        this.options.log('engine key not kept', { namespace, vendor });
        return refuse(res, 503, 'KEY_STORE_UNAVAILABLE');
      }
      this.options.log('engine key kept', { namespace, vendor, staged: body?.staged === true });
      return send(res, 200, { stored: true });
    }
    if (parts.length === 5 && parts[4] === 'promote' && method === 'POST') {
      req.resume();
      const promoted = await keys.promote(ns, partition, vendor);
      if (promoted) this.options.log('engine key promoted', { namespace, vendor });
      return send(res, 200, { promoted });
    }
    if (parts.length === 4 && method === 'DELETE') {
      req.resume();
      const staged = url.searchParams.get('staged') === '1';
      await keys.delete(ns, partition, vendor, staged);
      this.options.log('engine key removed', { namespace, vendor, staged });
      return send(res, 200, { deleted: true });
    }
    req.resume();
    refuse(res, 404, 'NOT_FOUND');
  }

  private async wrappedKeys(req: http.IncomingMessage, res: http.ServerResponse, partition: string): Promise<void> {
    const port = this.options.wrappedKeys;
    if (!port) {
      req.resume();
      return refuse(res, 404, 'NOT_FOUND');
    }
    const body = await readJson(req).catch(() => undefined) as { keys?: unknown } | null | undefined;
    const items = body?.keys;
    if (!Array.isArray(items) || items.length > MAX_WRAPPED_KEYS || !items.every(isWrappedKeyItem)) return refuse(res, 400, 'INVALID_INPUT');
    try {
      const outcome = await port.apply(partition, items, () => res.destroyed);
      this.options.log('engine wrapped keys', { accepted: outcome.accepted.length, kept: outcome.kept.length });
      return send(res, 200, outcome);
    } catch {
      this.options.log('engine wrapped keys not opened', { count: items.length });
      return refuse(res, 503, 'KEY_STORE_UNAVAILABLE');
    }
  }

  private async keysNotTaken(req: http.IncomingMessage, res: http.ServerResponse, partition: string): Promise<void> {
    const body = await readJson(req).catch(() => undefined) as { names?: unknown } | null | undefined;
    if (!this.options.keysNotTaken) return refuse(res, 404, 'NOT_FOUND');
    const names = body?.names;
    if (!Array.isArray(names) || names.length > MAX_UPLOADED_KEYS || !names.every((name) => typeof name === 'string' && KEY_LABEL.test(name))) return refuse(res, 400, 'INVALID_INPUT');
    this.options.keysNotTaken(partition, names);
    return send(res, 200, {});
  }

  private async uploadKeys(req: http.IncomingMessage, res: http.ServerResponse, partition: string): Promise<void> {
    const upload = this.options.uploadKeys;
    // The body is read before any answer, so a sidecar sending one hears the answer rather than a closed socket.
    const body = await readJson(req).catch(() => undefined) as { keys?: unknown } | null | undefined;
    if (!upload) return refuse(res, 404, 'NOT_FOUND');
    const items = body?.keys;
    if (!Array.isArray(items) || items.length > MAX_UPLOADED_KEYS || !items.every((item) => isVendorKeyUploadItem(item, CLOUD_VENDOR, KEY_VENDOR, KEY_NAMESPACES))) {
      return refuse(res, 400, 'INVALID_INPUT');
    }
    try {
      const outcome = await upload(partition, items);
      this.options.log('engine keys uploaded', { uploaded: outcome.uploaded.length, failed: outcome.failed.length });
      return send(res, 200, outcome);
    } catch {
      this.options.log('engine keys not uploaded', { count: items.length });
      return refuse(res, 503, 'KEY_STORE_UNAVAILABLE');
    }
  }

  private async coding(req: http.IncomingMessage, res: http.ServerResponse, url: URL, method: string, partition: string): Promise<void> {
    const coding = this.options.coding;
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts.length === 2 && method === 'POST') {
      const body = await readJson(req).catch(() => undefined);
      if (body === undefined || body === null) return refuse(res, 400, 'INVALID_INPUT');
      const started = await coding.start(partition, body);
      if ('code' in started) return refuse(res, started.status, started.code);
      this.options.log('engine coding job', { jobId: started.jobId });
      return send(res, 200, started);
    }
    const jobId = parts[2] ? decodeURIComponent(parts[2]) : '';
    if (!jobId) return refuse(res, 404, 'NOT_FOUND');
    if (parts.length === 3 && method === 'GET') {
      const job = coding.get(partition, jobId);
      return job ? send(res, 200, job) : refuse(res, 404, 'CODING_JOB_NOT_FOUND');
    }
    if (parts.length === 4 && parts[3] === 'events' && method === 'GET') return this.events(req, res, url, partition, jobId);
    if (parts.length === 4 && parts[3] === 'answer' && method === 'POST') {
      const body = await readJson(req).catch(() => undefined);
      return coding.answer(partition, jobId, body) ? send(res, 200, { answered: true }) : refuse(res, 409, 'CODING_QUESTION_NOT_OPEN');
    }
    if (parts.length === 4 && parts[3] === 'stop' && method === 'POST') {
      req.resume();
      return send(res, 200, { stopped: coding.stop(partition, jobId) });
    }
    req.resume();
    refuse(res, 404, 'NOT_FOUND');
  }

  /**
   * A job's stream as server-sent events (the Mac host's coding binding): `event: event` for each
   * CLI event with `id:` its seq, from `?from=` (or after `Last-Event-ID`); `event: question` for
   * each open question, the runner's request with `request_id`; then `event: finish` with
   * `{"result"}` or `event: fail` with `{"code", "params"}`, and the stream ends. Questions and the
   * end carry no id: only events advance the sidecar's seq.
   */
  private events(req: http.IncomingMessage, res: http.ServerResponse, url: URL, partition: string, jobId: string): void {
    const coding = this.options.coding;
    const fromQuery = Number(url.searchParams.get('from'));
    const lastId = Number(req.headers['last-event-id']);
    let next = Number.isInteger(fromQuery) && fromQuery > 0 ? fromQuery : Number.isInteger(lastId) && lastId > 0 ? lastId + 1 : 1;
    const first = coding.events(partition, jobId, next);
    if (!first) return refuse(res, 404, 'CODING_JOB_NOT_FOUND');
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    res.flushHeaders();
    let closed = false;
    const asked = new Set<string>();
    const flush = (events: PortJobEvent[]) => {
      for (const { seq, event } of events) {
        res.write(`id: ${seq}\nevent: event\ndata: ${JSON.stringify(event)}\n\n`);
        next = seq + 1;
      }
      for (const question of coding.questions(partition, jobId)) {
        if (asked.has(question.requestId)) continue;
        asked.add(question.requestId);
        const request = question.request && typeof question.request === 'object' ? question.request as Record<string, unknown> : {};
        res.write(`event: question\ndata: ${JSON.stringify({ ...request, request_id: question.requestId })}\n\n`);
      }
      const end = coding.ended(partition, jobId);
      if (end && !closed) {
        closed = true;
        const [kind, data] = end.status === 'finished' ? ['finish', { result: end.result }] : ['fail', { code: end.code, params: end.params }];
        res.end(`event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`);
        stop();
      }
    };
    const stop = coding.watch(jobId, () => {
      if (!closed) flush(coding.events(partition, jobId, next) ?? []);
    });
    res.on('close', () => {
      closed = true;
      stop();
    });
    flush(first);
  }

  private async mcp(req: http.IncomingMessage, res: http.ServerResponse, url: URL, method: string, partition: string): Promise<void> {
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[1] === 'servers' && parts.length === 4 && parts[3] === 'call' && method === 'POST') {
      const serverId = decodeURIComponent(parts[2]);
      const body = await readJson(req).catch(() => undefined) as { tool?: unknown; arguments?: unknown; agentName?: unknown } | null | undefined;
      if (!body || typeof body.tool !== 'string' || (body.arguments !== undefined && (typeof body.arguments !== 'object' || body.arguments === null || Array.isArray(body.arguments)))) {
        return refuse(res, 400, 'INVALID_INPUT');
      }
      const started = Date.now();
      const left = new AbortController();
      res.once('close', () => left.abort());
      try {
        const result = await this.options.mcp.call(partition, serverId, body.tool, (body.arguments ?? {}) as Record<string, unknown>, {
          caller: left.signal, ...(typeof body.agentName === 'string' && body.agentName && { by: { agentName: body.agentName, stepName: null } }),
        });
        this.options.log('engine mcp call', { ok: !!result && !result.isError, ms: Date.now() - started });
        return result ? send(res, 200, result) : refuse(res, 404, 'MCP_SERVER_NOT_FOUND');
      } catch {
        this.options.log('engine mcp call', { ok: false, ms: Date.now() - started });
        return refuse(res, 502, 'MCP_SERVER_FAILED');
      }
    }
    req.resume();
    refuse(res, 404, 'NOT_FOUND');
  }
}
