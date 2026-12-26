import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';

/** The runner API's request and response shapes, shared with the proxy and retrieval tests (UA-118). */
export const CONTRACT_DIR = path.join(__dirname, '..', '..', '..', 'genai-proxy-server', 'src', 'test', 'resources', 'runner-api');

export function contract(name: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(CONTRACT_DIR, name), 'utf8'));
}

export interface RecordedRequest {
  method: string;
  path: string;
  /** Values of a route's :name segments. */
  params: Record<string, string>;
  /** The query string's values. */
  query: Record<string, string>;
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
  /** Raw bytes, sent a piece at a time with a pause between, so a download's progress can be watched. */
  bytes?: { contentType: string; pieces: Buffer[]; pauseMs: number };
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
// The token is put together here, so it isn't in the page's source: the page is cached on disk,
// and the tests check the app writes the token nowhere.
fetch('/api/ping', { headers: { Authorization: 'Bearer ' + ${JSON.stringify(STUB_TOKEN.split('-'))}.join('-') } })
  .then(function (r) { document.getElementById('status').textContent = 'pinged ' + r.status; })
  .catch(function (e) { document.getElementById('status').textContent = 'failed ' + e; });
</script>
</body></html>`;
}

/** A coding job on the fake server, with what the runner sent for it. */
export interface FakeJob {
  job: Record<string, unknown> & { jobId: string };
  status: 'queued' | 'running' | 'finished' | 'failed' | 'stopped';
  /** When the runner's jobs/next call was handed this job, on this server's clock. */
  claimedAt?: number;
  events: { seq: number; type: string; [key: string]: unknown }[];
  result?: Record<string, unknown>;
  failure?: { code: string; params: Record<string, string> };
  /** What the runner said just before the CLI started: the folder, CLI version, level and approval. */
  start?: Record<string, unknown>;
  /** The connector calls the runner made through the MCP bridge. */
  mcpCalls: FakeMcpCall[];
  /** The questions the runner put to the person, in order (question.request.json). */
  questions: FakeQuestion[];
}

/** A question to the person, and its answer once given with answerQuestion. */
export interface FakeQuestion {
  questionId: string;
  request: Record<string, unknown> & { request_id: string; prompt: string };
  status: 'open' | 'answered' | 'withdrawn';
  reply?: string;
  selections?: string[];
}

/** A connector call through the MCP bridge, as mcp-call.request.json has it. */
export interface FakeMcpCall {
  connector: string;
  tool: string;
  arguments?: Record<string, unknown>;
}

/** The zip the feed's link serves: four pieces of 256 KiB, a pause apart, so a download's progress shows. */
export const FAKE_ZIP_PIECES = 4;
export const FAKE_ZIP_PIECE_BYTES = 256 * 1024;
export const FAKE_ZIP_BYTES = FAKE_ZIP_PIECES * FAKE_ZIP_PIECE_BYTES;
const FAKE_ZIP_PAUSE_MS = 150;
const fakeZipPieces = (): Buffer[] => Array.from({ length: FAKE_ZIP_PIECES }, () => Buffer.alloc(FAKE_ZIP_PIECE_BYTES, 0x5a));
/** The served zip's SHA-256, which the feed gives as the release workflow does (UA-711). */
export const FAKE_ZIP_SHA256 = crypto.createHash('sha256').update(Buffer.concat(fakeZipPieces())).digest('hex');

/** An engine package on the feed (`engines`), as the release workflow lists one (UA-601), with the zip it serves. */
export interface FakeEnginePackage {
  version: string;
  bytes: number;
  sha256: string;
  manifestSha256: string;
  minimumMacOS?: string;
  zip: Buffer;
}

/** A release on the update feed, as the release workflow publishes it. */
export interface FakeRelease {
  currentRelease: string;
  minimumVersion?: string;
  notes?: string;
  /** The engine version the release is paired with (UA-601); the updater downloads it before the zip. */
  engine?: string;
  /** The engine packages the feed offers. */
  engines?: FakeEnginePackage[];
  /** The zip's SHA-256 the feed gives: FAKE_ZIP_SHA256 by default; null gives none, as a release from before the key. */
  sha256?: string | null;
}

/** A saved coding preference, as preference.response.json has it. */
export interface FakePreference {
  scope: string;
  id: string;
  level: string;
  setAt: string;
  name?: string | null;
  mcpServers?: { kind: string; id: string }[];
}

/** A job as job.response.json has it, with these changes. */
export function contractJob(overrides: Record<string, unknown> = {}, settings: Record<string, unknown> = {}): FakeJob['job'] {
  const base = contract('job.response.json');
  return { ...base, status: 'running', lastSeq: 0, ...overrides, settings: { ...(base.settings as object), ...settings } } as unknown as FakeJob['job'];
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
    this.route('GET /settings', () => ({ html: '<!doctype html><title>Settings</title><h1>Settings page</h1>' }));
    this.route('GET /api/ping', () => ({ json: { ok: true } }));
    this.route('POST /api/v1/desktop/runners', (req) => {
      const body = JSON.parse(req.body || '{}');
      return { json: { ...contract('runner.response.json'), runnerId: body.runnerId, deviceName: body.deviceName,
        appVersion: body.appVersion, adapters: body.adapters ?? [], lastHeartbeat: new Date().toISOString() } };
    });
    this.route('POST /api/v1/desktop/runners/:runnerId/heartbeat', () => ({
      json: { stopJobIds: [...this.jobs.values()].filter((j) => j.status === 'stopped').map((j) => j.job.jobId) },
    }));
    this.route('GET /api/v1/desktop/runners/:runnerId/jobs/next', async () => {
      const next = [...this.jobs.values()].find((j) => j.status === 'queued');
      if (!next) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return { status: 204 };
      }
      next.status = 'running';
      next.claimedAt = Date.now();
      return { json: this.resolved(next.job) };
    });
    this.route('POST /api/v1/desktop/runners/:runnerId/jobs/:jobId/events', (req) => {
      const job = this.jobs.get(req.params.jobId);
      if (!job) return { status: 404, json: { code: 'DESKTOP_JOB_NOT_FOUND' } };
      if (job.status !== 'running') return { status: 409, json: { code: 'DESKTOP_JOB_NOT_RUNNING', params: { status: job.status } } };
      const events = JSON.parse(req.body).events as FakeJob['events'];
      if (events[0].seq > job.events.length + 1) {
        return { status: 409, json: { ...contract('gap.response.json'), params: { jobId: job.job.jobId, expectedSeq: String(job.events.length + 1) } } };
      }
      for (const event of events) if (event.seq === job.events.length + 1) job.events.push(event);
      return { json: { jobId: job.job.jobId, lastSeq: job.events.length, accepted: events.length } };
    });
    this.route('POST /api/v1/desktop/runners/:runnerId/jobs/:jobId/finish', (req) => this.end(req.params.jobId, 'finished', (job) => {
      job.result = JSON.parse(req.body).result;
    }));
    this.route('POST /api/v1/desktop/runners/:runnerId/jobs/:jobId/fail', (req) => this.end(req.params.jobId, 'failed', (job) => {
      job.failure = JSON.parse(req.body);
    }));
    this.route('POST /api/v1/desktop/runners/:runnerId/jobs/:jobId/questions', (req) => {
      const job = this.jobs.get(req.params.jobId);
      if (!job) return { status: 404, json: { code: 'DESKTOP_JOB_NOT_FOUND' } };
      if (job.status !== 'running') return { status: 409, json: { code: 'DESKTOP_JOB_NOT_RUNNING', params: { status: job.status } } };
      const request = JSON.parse(req.body).request as FakeQuestion['request'];
      const question: FakeQuestion = { questionId: `cq_${this.questionCount++}`, request, status: 'open' };
      job.questions.push(question);
      return { json: { ...contract('question.response.json'), questionId: question.questionId, requestId: request.request_id } };
    });
    this.route('GET /api/v1/desktop/runners/:runnerId/jobs/:jobId/questions/:questionId', async (req) => {
      const job = this.jobs.get(req.params.jobId);
      const question = job?.questions.find((q) => q.questionId === req.params.questionId);
      if (!job || !question) return { status: 404, json: { code: 'DESKTOP_QUESTION_NOT_FOUND' } };
      const wait = Math.min(25, Number(req.query.wait ?? 0)) * 1000;
      const end = Date.now() + wait;
      while (question.status === 'open' && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 50));
      if (question.status === 'withdrawn') return { status: 410, json: { code: 'DESKTOP_QUESTION_WITHDRAWN' } };
      if (question.status === 'open') return { status: 204 };
      return { json: { ...contract('answer.response.json'), questionId: question.questionId, reply: question.reply, selections: question.selections ?? [] } };
    });
    this.route('POST /api/v1/desktop/runners/:runnerId/jobs/:jobId/start', (req) => {
      const job = this.jobs.get(req.params.jobId);
      if (!job) return { status: 404, json: { code: 'DESKTOP_JOB_NOT_FOUND' } };
      job.start = JSON.parse(req.body);
      const ticked = (job.start?.mcpServers ?? []) as { kind: string; id: string }[];
      if (!ticked.length) return { status: 204 };
      const servers = this.resolveServers(ticked);
      job.job = { ...job.job, preferences: { ...(job.job.preferences as object), mcpServers: servers } };
      return { json: { mcpServers: servers } };
    });
    // The MCP bridge: a running job's connector tools, and a call to one of them.
    this.route('GET /api/v1/desktop/runners/:runnerId/jobs/:jobId/mcp/tools', (req) => {
      const job = this.jobs.get(req.params.jobId);
      if (!job) return { status: 404, json: { code: 'DESKTOP_JOB_NOT_FOUND' } };
      if (job.status !== 'running') return { status: 409, json: { code: 'DESKTOP_JOB_NOT_RUNNING' } };
      return { json: contract('mcp-tools.response.json') };
    });
    this.route('POST /api/v1/desktop/runners/:runnerId/jobs/:jobId/mcp/call', (req) => {
      const job = this.jobs.get(req.params.jobId);
      if (!job) return { status: 404, json: { code: 'DESKTOP_JOB_NOT_FOUND' } };
      if (job.status !== 'running') return { status: 409, json: { code: 'DESKTOP_JOB_NOT_RUNNING' } };
      const call = JSON.parse(req.body) as FakeMcpCall;
      job.mcpCalls.push(call);
      const allowed = (contract('mcp-tools.response.json') as { tools: { connector: string }[] }).tools.some((t) => t.connector === call.connector);
      return allowed ? { json: contract('mcp-call.response.json') } : { status: 403, json: { code: 'CODING_MCP_CONNECTOR_NOT_ALLOWED' } };
    });
    // The update feed, in Squirrel.Mac's JSON format; 404 while no release is published.
    this.route('GET /api/v1/desktop/releases', () => {
      const release = this.release;
      if (!release) return { status: 404, json: { code: 'DESKTOP_RELEASE_NOT_FOUND' } };
      const version = release.currentRelease;
      return { json: {
        currentRelease: version,
        ...(release.minimumVersion && { minimumVersion: release.minimumVersion }),
        releases: [{ version, ...(release.engine && { engine: release.engine }), updateTo: {
          version, name: `Unbiase Code ${version}`, notes: release.notes ?? '', pub_date: new Date().toISOString(), url: `${this.url}/api/v1/desktop/releases/${version}/zip`,
          ...(release.sha256 !== null && { sha256: release.sha256 ?? FAKE_ZIP_SHA256 }),
        } }],
        ...(release.engines && { engines: release.engines.map(({ zip: _zip, ...entry }) => ({ ...entry, packageUrl: `/api/v1/desktop/releases/download?engine=${entry.version}` })) }),
      } };
    });
    // An engine package's zip (UA-601), by the feed's `packageUrl`.
    this.route('GET /api/v1/desktop/releases/download', (req) => {
      const engine = this.release?.engines?.find((entry) => entry.version === req.query.engine);
      if (!engine) return { status: 404, json: { code: 'DESKTOP_RELEASE_NOT_FOUND' } };
      return { bytes: { contentType: 'application/zip', pieces: [engine.zip], pauseMs: 0 } };
    });
    this.route('GET /api/v1/desktop/releases/:version/zip', (req) => {
      const release = this.release;
      if (!release || req.params.version !== release.currentRelease) return { status: 404, json: { code: 'DESKTOP_RELEASE_NOT_FOUND' } };
      return { bytes: { contentType: 'application/zip', pieces: fakeZipPieces(), pauseMs: FAKE_ZIP_PAUSE_MS } };
    });
    this.route('GET /api/v1/connectors', () => ({ json: { connectors: this.connectors } }));
    this.route('GET /api/v1/local-mcp-servers', () => ({ json: { servers: this.localServers } }));
    this.route('PUT /api/v1/local-mcp-servers/:serverId/tools', (req) => {
      this.localToolReports.push({ serverId: req.params.serverId, ...JSON.parse(req.body) });
      return { json: { ...contract('local-mcp-server.response.json'), id: req.params.serverId, tools: JSON.parse(req.body).tools } };
    });
    this.route('GET /api/v1/coding-preferences', () => ({ json: { preferences: [...this.preferences.values()] } }));
    this.route('PUT /api/v1/coding-preferences/:scope/:id', (req) => {
      const body = JSON.parse(req.body) as { level: string; mcpServers?: { kind: string; id: string }[] };
      const before = this.preferences.get(`${req.params.scope}#${req.params.id}`);
      const saved = { ...contract('preference.response.json'), scope: req.params.scope, id: req.params.id, level: body.level,
        mcpServers: body.mcpServers ?? before?.mcpServers ?? [], setAt: new Date().toISOString() } as FakePreference;
      this.preferences.set(`${saved.scope}#${saved.id}`, saved);
      return { json: saved };
    });
    this.route('DELETE /api/v1/coding-preferences/:scope/:id', (req) =>
      this.preferences.delete(`${req.params.scope}#${req.params.id}`) ? { status: 204 } : { status: 404, json: { code: 'CODING_PREFERENCE_NOT_FOUND' } });
  }

  private questionCount = 1;
  private release: FakeRelease | null = null;
  private updateRequired: { minimumVersion: string; currentRelease?: string } | null = null;

  /** Publishes a release on the update feed, or takes it down (404) with null. */
  publishRelease(release: FakeRelease | null): this {
    this.release = release;
    return this;
  }

  /**
   * Refuses every runner call (/api/v1/desktop/runners/**) with 426 DESKTOP_UPDATE_REQUIRED, as our
   * server does for an app below the minimum version; null takes this version again.
   */
  requireUpdate(required: { minimumVersion: string; currentRelease?: string } | null): this {
    this.updateRequired = required;
    return this;
  }

  /** The tools runners reported for local MCP servers, in order. */
  readonly localToolReports: { serverId: string; tools: { name: string }[] }[] = [];

  /** The coding preferences saved in "our app", by "<scope>#<id>". */
  readonly preferences = new Map<string, FakePreference>();

  savePreference(scope: string, id: string, level: string, name?: string, setAt = new Date().toISOString()): void {
    this.preferences.set(`${scope}#${id}`, { ...contract('preference.response.json'), scope, id, level, name: name ?? null, setAt, mcpServers: [] } as FakePreference);
  }

  /** The account's connectors and local MCP servers, as "our app" lists them. */
  readonly connectors: { id: string; kind: string; label: string }[] = [];
  readonly localServers: { id: string; name: string; command: string; args: string[]; secretNames: string[] }[] = [];

  /** The servers ticked in the run dialog, as our app checks them: a connector by id and name, a local server in full. */
  private resolveServers(refs: { kind: string; id: string }[]): Record<string, unknown>[] {
    return refs.flatMap((ref) => {
      if (ref.kind === 'connector') {
        const c = this.connectors.find((x) => x.id === ref.id);
        return c ? [{ kind: 'connector', id: c.id, name: c.label }] : [];
      }
      const l = this.localServers.find((x) => x.id === ref.id);
      return l ? [{ kind: 'local', ...l }] : [];
    });
  }

  /** A job with no level gets the chat's saved one, else its project's, as our app resolves them. */
  private resolved(job: FakeJob['job']): FakeJob['job'] {
    const prefs = job.preferences as { level?: string | null; conversationId?: string | null; projectId?: string | null } | null | undefined;
    if (!prefs || prefs.level) return job;
    const saved = (prefs.conversationId && this.preferences.get(`chat#${prefs.conversationId}`))
      || (prefs.projectId && this.preferences.get(`project#${prefs.projectId}`));
    return saved ? { ...job, preferences: { ...prefs, level: saved.level, source: saved.scope } } : job;
  }

  /** The jobs, by id: queue one with queueJob, stop it with stopJob. */
  readonly jobs = new Map<string, FakeJob>();

  queueJob(job: FakeJob['job']): FakeJob {
    const entry: FakeJob = { job, status: 'queued', events: [], mcpCalls: [], questions: [] };
    this.jobs.set(job.jobId, entry);
    return entry;
  }

  /** Stops a job as the run does: the runner learns from its next heartbeat. */
  stopJob(jobId: string): void {
    const job = this.jobs.get(jobId);
    if (job && (job.status === 'queued' || job.status === 'running')) job.status = 'stopped';
    this.withdraw(job);
  }

  /** The person's answer to a question the runner asked; its long poll returns it. */
  answerQuestion(questionId: string, reply: string, selections?: string[]): void {
    for (const job of this.jobs.values()) {
      const question = job.questions.find((q) => q.questionId === questionId);
      if (question && question.status === 'open') Object.assign(question, { status: 'answered', reply, ...(selections && { selections }) });
    }
  }

  /** A job that ended takes its open questions with it. */
  private withdraw(job: FakeJob | undefined): void {
    for (const question of job?.questions ?? []) if (question.status === 'open') question.status = 'withdrawn';
  }

  /** The preferences the runner saved. */
  savedPreferences(): { scope: string; id: string; level: string }[] {
    return this.requests.filter((r) => r.method === 'PUT' && r.path.startsWith('/api/v1/coding-preferences/'))
      .map((r) => ({ scope: r.params.scope, id: r.params.id, level: JSON.parse(r.body).level }));
  }

  private end(jobId: string, status: 'finished' | 'failed', keep: (job: FakeJob) => void): RouteReply {
    const job = this.jobs.get(jobId);
    if (!job) return { status: 404, json: { code: 'DESKTOP_JOB_NOT_FOUND' } };
    if (job.status !== 'running') return { status: 409, json: { code: 'DESKTOP_JOB_NOT_RUNNING', params: { status: job.status } } };
    job.status = status;
    keep(job);
    this.withdraw(job);
    return { json: { ...job.job, status } };
  }

  /** The runner's registrations and heartbeats so far. */
  runnerCalls(): { registrations: RecordedRequest[]; heartbeats: RecordedRequest[] } {
    return {
      registrations: this.requests.filter((r) => r.method === 'POST' && r.path === '/api/v1/desktop/runners'),
      heartbeats: this.requests.filter((r) => r.method === 'POST' && /^\/api\/v1\/desktop\/runners\/[^/]+\/heartbeat$/.test(r.path)),
    };
  }

  /** The route for a request: an exact "METHOD /path", else one with :name segments. */
  private match(method: string, requestPath: string): { handler: RouteHandler; params: Record<string, string> } | null {
    const exact = this.routes.get(`${method} ${requestPath}`);
    if (exact) return { handler: exact, params: {} };
    const parts = requestPath.split('/');
    for (const [key, handler] of this.routes) {
      const [routeMethod, routePath] = key.split(' ');
      const routeParts = routePath.split('/');
      if (routeMethod !== method || routeParts.length !== parts.length) continue;
      const params: Record<string, string> = {};
      const fits = routeParts.every((part, i) => {
        if (part.startsWith(':')) {
          params[part.slice(1)] = decodeURIComponent(parts[i]);
          return parts[i] !== '';
        }
        return part === parts[i];
      });
      if (fits) return { handler, params };
    }
    return null;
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

  /** Starts on a free port, or on `port` to come back where it was after stop(). */
  async start(port = 0): Promise<this> {
    this.server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(port, '127.0.0.1', resolve));
    return this;
  }

  get port(): number {
    if (!this.server) throw new Error('FakeServer is not started');
    return (this.server.address() as AddressInfo).port;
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
    const [path, search = ''] = (req.url ?? '/').split('?');
    const route = this.match(req.method ?? 'GET', path);
    const recorded: RecordedRequest = {
      method: req.method ?? 'GET',
      path,
      params: route?.params ?? {},
      query: Object.fromEntries(new URLSearchParams(search)),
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

    if (this.updateRequired && (path === '/api/v1/desktop/runners' || path.startsWith('/api/v1/desktop/runners/'))) {
      res.writeHead(426, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'DESKTOP_UPDATE_REQUIRED', params: this.updateRequired }));
      return;
    }

    const handler = route?.handler;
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
    if (result.bytes !== undefined) {
      const { contentType, pieces, pauseMs } = result.bytes;
      res.writeHead(result.status ?? 200, { 'content-type': contentType, 'content-length': pieces.reduce((sum, piece) => sum + piece.length, 0) });
      for (const [i, piece] of pieces.entries()) {
        if (i > 0) await new Promise((r) => setTimeout(r, pauseMs));
        if (res.destroyed) return;
        res.write(piece);
      }
      res.end();
      return;
    }
    if (result.status === 204) {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(result.status ?? 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result.json ?? {}));
  }
}
