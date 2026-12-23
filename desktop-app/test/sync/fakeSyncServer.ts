import http from 'http';
import crypto from 'crypto';
import { AddressInfo } from 'net';

/**
 * Our API's Build sync routes, in memory, with the server's rules: UUIDv4 ids, the row and byte
 * caps, agents first with an id map, last writer wins by updatedAt, tombstones win, messages
 * insert-only, jobs idempotent with sequence-checked events, a clock clamp, a cursor over every
 * change, and 426 below the minimum version.
 */
export interface FakeRow { id: string; updatedAt: string; deletedAt?: string | null; [key: string]: unknown }

export interface FakeJob { record: Record<string, unknown>; events: Record<string, unknown>[]; diff: string | null }

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CLOCK_AHEAD_MS = 5 * 60_000;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

interface Change { seq: number; table: string; id: string }

export class FakeSyncServer {
  readonly agents = new Map<string, FakeRow & { clientId: string; spec: unknown }>();
  readonly projects = new Map<string, FakeRow>();
  readonly conversations = new Map<string, FakeRow>();
  readonly messages = new Map<string, Record<string, unknown>>();
  readonly jobs = new Map<string, FakeJob>();
  readonly pushes: unknown[] = [];
  readonly pulls: { since: string | null; limit: number }[] = [];
  /** The next pushes fail with this status (and body) until the count runs out. */
  failures: { status: number; body?: unknown; remaining: number } | null = null;
  /** Drops the next n connections. */
  drops = 0;
  /** Loses the next n push replies after applying them (the client sees no answer). */
  loseReplies = 0;
  minimumVersion: string | null = null;
  now: () => number = Date.now;
  private changes: Change[] = [];
  private seq = 0;
  private server: http.Server | null = null;
  url = '';

  async start(): Promise<this> {
    this.server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  stop(): void {
    this.server?.close();
    this.server?.closeAllConnections();
  }

  /** A change made on another client: the row is stored and the cursor moves. */
  putConversation(row: FakeRow): void {
    this.conversations.set(row.id, { ...this.conversations.get(row.id), ...row });
    this.record('conversations', row.id);
  }

  putMessage(row: Record<string, unknown> & { id: string; conversationId: string }): void {
    this.messages.set(row.id, { sequence: this.sequenceFor(row.conversationId), role: 'user', text: '', createdAt: new Date(this.now()).toISOString(), ...row });
    this.record('messages', row.id);
  }

  putProject(row: FakeRow): void {
    this.projects.set(row.id, { ...this.projects.get(row.id), ...row });
    this.record('projects', row.id);
  }

  putAgent(row: FakeRow & { spec: unknown; clientId?: string }): void {
    this.agents.set(row.id, { clientId: row.id, ...this.agents.get(row.id), ...row });
    this.record('agents', row.id);
  }

  deleteConversation(id: string, deletedAt = new Date(this.now()).toISOString()): void {
    const row = this.conversations.get(id);
    if (row) this.conversations.set(id, { ...row, deletedAt, updatedAt: deletedAt });
    this.record('conversations', id);
  }

  private sequenceFor(conversationId: string): number {
    return [...this.messages.values()].filter((m) => m.conversationId === conversationId).length + 1;
  }

  private record(table: string, id: string): void {
    this.changes = this.changes.filter((c) => !(c.table === table && c.id === id));
    this.changes.push({ seq: ++this.seq, table, id });
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (this.drops > 0) {
      this.drops--;
      req.socket.destroy();
      return;
    }
    const url = new URL(req.url ?? '/', this.url);
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/health') return reply(200, { ok: true });
    if (url.pathname !== '/api/v1/sync/build') return reply(404, { code: 'NOT_FOUND' });
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const answer = this.respond({ method: req.method ?? 'GET', query: url.searchParams, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
    if (answer === null) {
      req.socket.destroy();
      return;
    }
    return reply(answer.status, answer.body);
  }

  /**
   * The sync route's answer to one request, for this server and for a FakeServer that mounts the
   * route (the e2e suites, where the app has one API origin). Null when the reply is to be lost.
   */
  respond(request: { method: string; query: URLSearchParams; headers: http.IncomingHttpHeaders; body: string }): { status: number; body: unknown } | null {
    const { method, query, headers, body: text } = request;
    if (!headers.authorization?.startsWith('Bearer ')) return { status: 401, body: { code: 'UNAUTHORIZED' } };
    const version = /GenflowlyDesktop\/(\S+)/.exec(headers['user-agent'] ?? '')?.[1];
    if (this.minimumVersion && (!version || compareVersions(version, this.minimumVersion) < 0)) {
      return { status: 426, body: { code: 'DESKTOP_UPDATE_REQUIRED', params: { minimumVersion: this.minimumVersion } } };
    }
    if (method === 'GET') this.pulls.push({ since: query.get('since'), limit: Number(query.get('limit') ?? DEFAULT_LIMIT) });
    if (this.failures && this.failures.remaining > 0) {
      this.failures.remaining--;
      return { status: this.failures.status, body: this.failures.body ?? { code: 'FAILED' } };
    }
    if (method === 'GET') return { status: 200, body: this.pullPage(query.get('since'), Number(query.get('limit') ?? DEFAULT_LIMIT)) };
    if (text.length > 5 * 1024 * 1024) return { status: 413, body: { code: 'SYNC_TOO_LARGE' } };
    const body = JSON.parse(text) as Record<string, unknown[]>;
    this.pushes.push(body);
    for (const table of Object.values(body)) if (Array.isArray(table) && table.length > 500) return { status: 413, body: { code: 'SYNC_TOO_LARGE' } };
    const result = this.applyPush(body);
    if ('error' in result) return { status: 400, body: result.error };
    if (this.loseReplies > 0) {
      this.loseReplies--;
      return null;
    }
    return { status: 200, body: result };
  }

  private applyPush(body: Record<string, unknown[]>): { cursor: string; agentIds: Record<string, string>; rejected: unknown[]; clamped: unknown[] } | { error: unknown } {
    const rows = (table: string) => (Array.isArray(body[table]) ? (body[table] as Record<string, unknown>[]) : []);
    for (const table of ['agents', 'projects', 'conversations', 'pins', 'messages', 'tombstones']) {
      for (const row of rows(table)) if (typeof row.id !== 'string' || !UUID_V4.test(row.id)) return { error: { code: 'SYNC_BAD_ID', params: { table, id: String(row.id) } } };
    }
    for (const job of rows('jobs')) {
      const id = (job.record as Record<string, unknown> | undefined)?.jobId;
      if (typeof id !== 'string' || !UUID_V4.test(id)) return { error: { code: 'SYNC_BAD_ID', params: { table: 'jobs', id: String(id) } } };
    }
    const rejected: unknown[] = [];
    const clamped: unknown[] = [];
    const agentIds: Record<string, string> = {};
    const limit = new Date(this.now() + CLOCK_AHEAD_MS).toISOString();
    const clamp = (table: string, row: Record<string, unknown>): string => {
      const updatedAt = String(row.updatedAt);
      if (updatedAt <= limit) return updatedAt;
      const taken = new Date(this.now()).toISOString();
      clamped.push({ table, id: row.id, updatedAt: taken });
      return taken;
    };
    for (const row of rows('agents')) {
      const spec = row.spec as { nodes?: { nodeType: string }[] } | undefined;
      if (!spec?.nodes) {
        rejected.push({ table: 'agents', id: row.id, code: 'SYNC_AGENT_INVALID' });
        continue;
      }
      if (!spec.nodes.some((n) => n.nodeType === 'CODING_AGENT')) {
        rejected.push({ table: 'agents', id: row.id, code: 'SYNC_AGENT_NOT_CODING' });
        continue;
      }
      const existing = [...this.agents.values()].find((a) => a.clientId === row.id || a.id === row.id);
      const serverId = existing?.id ?? crypto.randomUUID();
      const updatedAt = clamp('agents', row);
      if (!existing || existing.updatedAt < updatedAt) {
        this.agents.set(serverId, { id: serverId, clientId: String(row.id), updatedAt, spec: { ...(row.spec as object), graphId: serverId } });
        this.record('agents', serverId);
      }
      agentIds[String(row.id)] = serverId;
    }
    for (const row of rows('tombstones')) {
      const table = row.table === 'conversations' ? this.conversations : row.table === 'projects' ? this.projects : null;
      if (!table) {
        rejected.push({ table: 'tombstones', id: row.id, code: 'SYNC_BAD_ROW' });
        continue;
      }
      const existing = table.get(String(row.id));
      table.set(String(row.id), { ...(existing ?? { id: String(row.id), createdAt: row.deletedAt }), updatedAt: String(row.deletedAt), deletedAt: String(row.deletedAt) } as FakeRow);
      this.record(String(row.table), String(row.id));
    }
    for (const row of rows('projects')) {
      const existing = this.projects.get(String(row.id));
      if (existing?.deletedAt) continue;
      const updatedAt = clamp('projects', row);
      if (existing && existing.updatedAt >= updatedAt) continue;
      this.projects.set(String(row.id), { ...existing, id: String(row.id), name: row.name, createdAt: existing?.createdAt ?? row.createdAt, updatedAt });
      this.record('projects', String(row.id));
    }
    for (const row of rows('conversations')) {
      const existing = this.conversations.get(String(row.id));
      if (existing?.deletedAt) continue;
      if (row.projectId && !this.projects.get(String(row.projectId))) {
        rejected.push({ table: 'conversations', id: row.id, code: 'SYNC_UNKNOWN_PARENT' });
        continue;
      }
      const agentId = typeof row.agentId === 'string' ? (agentIds[row.agentId] ?? row.agentId) : null;
      if (agentId && !String(agentId).startsWith('bundled:') && !this.agents.has(agentId)) {
        rejected.push({ table: 'conversations', id: row.id, code: 'SYNC_UNKNOWN_AGENT' });
        continue;
      }
      const updatedAt = clamp('conversations', row);
      if (existing && existing.updatedAt >= updatedAt) continue;
      this.conversations.set(String(row.id), {
        pinnedAt: null, ...existing, id: String(row.id), title: row.title ?? null, projectId: row.projectId ?? null, lastReadAt: row.lastReadAt ?? null, agentId, client: row.client ?? null,
        createdAt: existing?.createdAt ?? row.createdAt, updatedAt,
      });
      this.record('conversations', String(row.id));
    }
    for (const row of rows('pins')) {
      const existing = this.conversations.get(String(row.id));
      if (!existing || existing.deletedAt) continue;
      const updatedAt = clamp('pins', row);
      if (existing.updatedAt > updatedAt) continue;
      this.conversations.set(String(row.id), { ...existing, pinnedAt: row.pinnedAt ?? null, updatedAt: existing.updatedAt > updatedAt ? existing.updatedAt : updatedAt });
      this.record('conversations', String(row.id));
    }
    for (const row of rows('messages')) {
      if (this.messages.has(String(row.id))) continue;
      if (!this.conversations.get(String(row.conversationId))) {
        rejected.push({ table: 'messages', id: row.id, code: 'SYNC_UNKNOWN_CONVERSATION' });
        continue;
      }
      if (row.previousMessageId && !this.messages.has(String(row.previousMessageId))) {
        rejected.push({ table: 'messages', id: row.id, code: 'SYNC_UNKNOWN_PARENT' });
        continue;
      }
      this.messages.set(String(row.id), { ...row, sequence: this.sequenceFor(String(row.conversationId)) });
      this.record('messages', String(row.id));
    }
    for (const entry of rows('jobs')) {
      const record = entry.record as Record<string, unknown>;
      const jobId = String(record.jobId);
      const job = this.jobs.get(jobId) ?? { record: {}, events: [], diff: null };
      const events = (Array.isArray(entry.events) ? entry.events : []) as Record<string, unknown>[];
      const expected = job.events.length + 1;
      const first = events[0] ? Number(events[0].seq) : null;
      if (first !== null && first > expected) {
        rejected.push({ table: 'jobs', id: jobId, code: 'DESKTOP_EVENTS_GAP', params: { jobId, expectedSeq: expected } });
        continue;
      }
      job.record = { ...job.record, ...record };
      for (const event of events) if (Number(event.seq) === job.events.length + 1) job.events.push(event);
      if (Array.isArray(entry.diffChunks) && job.diff === null) job.diff = (entry.diffChunks as string[]).join('');
      this.jobs.set(jobId, job);
    }
    return { cursor: String(this.seq), agentIds, rejected, clamped };
  }

  private pullPage(since: string | null, limitAsked: number): Record<string, unknown> {
    const limit = Math.min(Math.max(1, limitAsked || DEFAULT_LIMIT), MAX_LIMIT);
    const from = since ? Number(since) : 0;
    const due = this.changes.filter((c) => c.seq > from).slice(0, limit);
    const page: Record<string, unknown[]> = { conversations: [], messages: [], projects: [], pins: [], tombstones: [], agents: [] };
    for (const change of due) {
      if (change.table === 'conversations') {
        const row = this.conversations.get(change.id)!;
        if (row.deletedAt) page.tombstones.push({ table: 'conversations', id: row.id, deletedAt: row.deletedAt });
        else {
          page.conversations.push({ title: null, projectId: null, pinnedAt: null, lastReadAt: null, lastReplyAt: null, agentId: null, parentConversationId: null, client: null, ...row, activityAt: row.updatedAt });
          page.pins.push({ id: row.id, pinnedAt: row.pinnedAt ?? null, updatedAt: row.updatedAt });
        }
      } else if (change.table === 'projects') {
        const row = this.projects.get(change.id)!;
        if (row.deletedAt) page.tombstones.push({ table: 'projects', id: row.id, deletedAt: row.deletedAt });
        else page.projects.push(row);
      } else if (change.table === 'messages') {
        page.messages.push(this.messages.get(change.id)!);
      } else if (change.table === 'agents') {
        const row = this.agents.get(change.id)!;
        if (row.deletedAt) page.tombstones.push({ table: 'agents', id: row.id, deletedAt: row.deletedAt });
        else page.agents.push({ id: row.id, clientId: row.clientId, updatedAt: row.updatedAt, spec: row.spec });
      }
    }
    const last = due.length ? due[due.length - 1].seq : from;
    return { cursor: String(last), hasMore: this.changes.some((c) => c.seq > last), ...page };
  }
}

function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((left[i] ?? 0) !== (right[i] ?? 0)) return (left[i] ?? 0) - (right[i] ?? 0);
  return 0;
}
