import http from 'http';
import crypto from 'crypto';
import { AddressInfo } from 'net';
import { holdsPlainSecret } from '../../src/connectors/credentialHeaders';
import { ConnectorError } from '../../src/connectors/messages';
import { connectorNameFrom } from '../../src/connectors/names';
import { importOperations, labelFor, slugFor } from '../../src/connectors/openapi';
import { sealingAad, SEALING_ALGORITHM, type Sealed, vendorKeyAad } from '../../src/connectors/sealing';
import { FrozenPart, InstructionBlock, renderBlocks } from '../../src/facade/instructionRenderer';

/**
 * Our API's Build sync routes, in memory, with the server's rules: UUIDv4 ids, the row and byte
 * caps, agents first with an id map, last writer wins by updatedAt, tombstones win, messages
 * insert-only, jobs idempotent with sequence-checked events, a clock clamp, a cursor over every
 * change, and 426 below the minimum version. As strict as the server wherever it compares times: a
 * pushed row is taken only when it is later than what is there, never at the same time, and one that
 * isn't is dropped without a word. A conversation has three clocks: `updatedAt` for its title,
 * project, agent and read mark, `pinUpdatedAt` for its pin, and `activityAt`, which orders the lists
 * and which no push compares. Parts and instructions as BuildSyncService does
 * them (UA-548): parts, then instructions, each made with the server's own id (PRT-, INS-) and the
 * Mac's kept as its client id, answered in partIds and instructionIds (Mac ids only); a known one
 * changed only by its creator or an EDIT sharee (else SYNC_FORBIDDEN) when the push is later than
 * its latest version, an instruction's last edit (a version a part's change or deletion made of it
 * is none), and then stamped with the server's time; an instruction's part ids
 * translated through the same push's map, SYNC_UNKNOWN_PART for one the server doesn't have, a
 * part block pinned past the part's latest pinned to it and the row clamped; the text rendered
 * here; a part's new version re-rendered into the instructions that follow it; tombstones by the
 * creator alone (SYNC_FORBIDDEN, table `tombstones`), a part someone else's instruction places
 * refused with PART_IN_USE and the creator's own frozen into text; the pull with clientId, role
 * and creatorName.
 *
 * The settings as BuildSyncService does them (UA-572), after every other table, in the order
 * connectors, localMcpServers, macKeys, codingPreferences, a row tombstoned in the same push
 * skipped: each with its shape checks (SYNC_BAD_ROW {table, field}), its time an instant clamped to
 * now past 5 minutes ahead, and last writer wins by it (the row stores the pushed time). An mcp
 * connector named by its id when that is a tool name, else from its label or host, taking the
 * first free `_2`… (or the one with its url) when another tool has the name, answered in
 * connectorIds; an openapi one by slugFor its url, with the import's checks, its rows replaced by
 * the pushed operations, SYNC_TOOL_NAME_TAKEN for an operation named like another tool. A Mac-run
 * server by its `lms_` id with the routes' checks; macKeys replacing one Mac's entry on each
 * server; a preference by `{scope}#{id}`, its agent and connector ids translated through the push,
 * its target and servers checked. Tombstones of the three (a connector's removal takes its key
 * unless another tool row uses it, never a built-in's). The pull's settings snapshot with its hash,
 * on every page whose settingsHash isn't it. And the key routes: the sealing key, and a sealed
 * connector key or LLM key (`/store-api-key`, UA-635) checked for shape, size and key id, stored
 * unopened (tests open it with the private key).
 */
export interface FakeRow { id: string; updatedAt: string; deletedAt?: string | null; [key: string]: unknown }

export interface FakeJob { record: Record<string, unknown>; events: Record<string, unknown>[]; diff: string | null }

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
/**
 * Any RFC 4122 UUID, for messages alone (BuildSyncService.UUID): the engine's turns name their
 * messages by content (`turn_semantics/ids.py`, version 3), as the proxy's own turns always did.
 * Every other table is v4, which is also how the id-mapped kinds tell a client id from a server one.
 */
const UUID_ANY = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CLOCK_AHEAD_MS = 5 * 60_000;
const MAX_TITLE_LENGTH = 200;
const NEW_CONVERSATION = { title: null, projectId: null, pinnedAt: null, pinUpdatedAt: null, lastReadAt: null, lastReplyAt: null, agentId: null, parentConversationId: null, client: null, space: 'build' };
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

/** BuildSyncService's settings rules. */
const MAX_SETTING_ID_LENGTH = 128;
const MAX_DEVICE_NAME_LENGTH = 128;
const NAME_SHAPE = /^[a-z][a-z0-9_]{2,63}$/;
const LOCAL_SERVER_ID = /^lms_[0-9a-f]{32}$/;
const RUNNER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SECRET_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
const SCOPES = ['chat', 'project', 'agent'];
const LEVELS = ['read', 'edit', 'edit_and_run'];
const BUILT_IN_TOOL_TYPES = ['WEB_SEARCH'];
const SETTINGS_TABLES = ['connectors', 'localMcpServers', 'codingPreferences'];
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

/** Instant.parse, or null: the server's reading of a row's time. */
function instantOf(value: unknown): number | null {
  if (typeof value !== 'string' || !ISO_INSTANT.test(value)) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) ? at : null;
}

/** Whether instant `a` is later than `b` (isAfter), for the kinds whose times the server reads as instants. */
const isAfter = (a: string, b: string): boolean => (instantOf(a) ?? 0) > (instantOf(b) ?? 0);

/** Instant.toString: no fraction when it is whole seconds. */
const javaInstant = (at: number): string => new Date(at).toISOString().replace('.000Z', 'Z');

/** A CustomerTools row: an mcp server's (its url and manifest), a spec operation's, or a tool of another kind. */
export interface FakeTool {
  name: string;
  provider: string;
  origin: string;
  originRef: string;
  label: string;
  description: string;
  credentialRef: string;
  /** mcp: the server's url and headers. */
  url?: string;
  headers?: Record<string, string>;
  tools?: Record<string, unknown>[];
  /** http: the operation's JSON fields. */
  parameters?: unknown;
  request?: unknown;
  responseTransform?: unknown;
  createdAt: string;
  updatedAt: string;
}

/** A CustomerLocalMcpServers item, with the Macs that hold all its secrets. */
export interface FakeLocalServer {
  id: string;
  name: string;
  command: string;
  args: string[];
  secretNames: string[];
  tools: { name: string; description: string | null }[];
  toolsReportedAt: string | null;
  createdAt: string;
  updatedAt: string;
  devices: Record<string, { name: string; at: string }>;
}

export interface FakePreference { scope: string; id: string; level: string; mcpServers: { kind: string; id: string }[]; setAt: string; updatedAt: string }

/** The process's one sealing key pair: RSA-4096, as the KMS key is (a 512-byte wrapped key). */
let sealingPair: crypto.KeyPairKeyObjectResult | null = null;
function sealingKeyPair(): crypto.KeyPairKeyObjectResult {
  sealingPair ??= crypto.generateKeyPairSync('rsa', { modulusLength: 4096 });
  return sealingPair;
}

/** A refusal a settings row's own checks raise, with the server's code and params. */
class Refusal extends Error {
  constructor(readonly code: string, readonly params: Record<string, unknown> = {}) {
    super(code);
  }
}

interface Change { seq: number; table: string; id: string }

/** The account the pushes come from; a part or instruction made by anyone else is someone else's. */
export const FAKE_ACCOUNT = 'me';

/** The proxy's save route for an LLM key, which a Mac's keys go up through sealed (UA-634, UA-635). */
export const STORE_API_KEY_PATH = '/api/v1/store-api-key';
/** The proxy's wording of a key status the page reads as valid (APIKeyStatus.VALID in the web app). */
export const KEY_STATUS_VALID = 'API key is valid';

/** A part or an instruction as the server keeps it, its versions oldest first. */
export interface FakeItem {
  id: string;
  clientId: string;
  updatedAt: string;
  /** An instruction's last edit: a version that a part's change or deletion made of it is none. */
  editedAt?: string;
  deletedAt?: string | null;
  name: string;
  creator: string;
  role: 'OWNER' | 'EDIT' | 'VIEW';
  creatorName?: string | null;
  visibility?: string;
  versions: Record<string, unknown>[];
}

const latestOf = (item: FakeItem): Record<string, unknown> => item.versions[item.versions.length - 1];
const isServerItemId = (prefix: string, id: string) => id.startsWith(`${prefix}-`) && UUID_V4.test(id.slice(prefix.length + 1));

export class FakeSyncServer {
  readonly agents = new Map<string, FakeRow & { clientId: string; spec: unknown }>();
  readonly parts = new Map<string, FakeItem>();
  readonly instructions = new Map<string, FakeItem>();
  readonly projects = new Map<string, FakeRow>();
  readonly conversations = new Map<string, FakeRow>();
  readonly messages = new Map<string, Record<string, unknown>>();
  readonly jobs = new Map<string, FakeJob>();
  /** The settings: tool rows by name, Mac-run servers by id, preferences by `{scope}#{id}`. */
  readonly tools = new Map<string, FakeTool>();
  readonly localServers = new Map<string, FakeLocalServer>();
  readonly preferences = new Map<string, FakePreference>();
  /** Stored tool credentials by toolType: a sealed one as `sealed:v1:` + base64 of its JSON, never opened here. */
  readonly toolCredentials = new Map<string, { authType: string; stored: string; savedAt: string }>();
  /** What each POST /tool-credentials said it may take the place of (UA-890). */
  readonly knownSavedAts: (string | undefined)[] = [];
  private keySaves = 0;
  /** The code each of these conversations is refused with, whatever is in it. */
  readonly refuse = new Map<string, string>();
  /** Every row a push had refused, across pushes. */
  readonly refusals: { table: string; id: string; code: string; params?: Record<string, unknown> }[] = [];
  /** Every POST /tool-credentials or /store-api-key body that carried the key itself rather than sealed. */
  readonly plainKeys: unknown[] = [];
  /** The account's LLM keys by the cloud's vendor name (OPENAI, CLAUDE, ...), as `POST /store-api-key` stored them sealed (UA-635). */
  readonly vendorKeys = new Map<string, { sealed: Sealed; storedAt: string }>();
  /** The sealing key's current id; `staleKeyIds` are handed out by the next GETs before it, as a key that just changed. */
  sealingKeyId = 'kms-key-1';
  staleKeyIds: string[] = [];
  /** The next calls to either credential route answer 503 KEY_SEALING_UNAVAILABLE. */
  sealingUnavailable = 0;
  readonly pushes: unknown[] = [];
  readonly pulls: { since: string | null; limit: number; settingsHash: string | null }[] = [];
  /** The next pushes fail with this status (and body) until the count runs out. */
  failures: { status: number; body?: unknown; remaining: number } | null = null;
  /** Drops the next n connections. */
  drops = 0;
  /** Loses the next n push replies after applying them (the client sees no answer). */
  loseReplies = 0;
  minimumVersion: string | null = null;
  now: () => number = Date.now;
  private changes: Change[] = [];
  /** The number of the last change: the cursor of a client that has them all. */
  seq = 0;
  private server: http.Server | null = null;
  url = '';

  async start(): Promise<this> {
    // Making the pair can take longer than a client waits for its answer.
    sealingKeyPair();
    this.server = http.createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  stop(): void {
    this.server?.close();
    this.server?.closeAllConnections();
  }

  /** A change made on another client: the row as it left it at its `updatedAt`, its pin with it unless that has a time of its own. */
  putConversation(row: FakeRow): void {
    const existing = this.conversations.get(row.id);
    const pinned = (row.pinnedAt ?? null) !== (existing?.pinnedAt ?? null) && 'pinnedAt' in row ? { pinUpdatedAt: row.updatedAt } : {};
    this.conversations.set(row.id, { ...NEW_CONVERSATION, ...existing, activityAt: row.updatedAt, ...pinned, ...row });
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

  /** The server's time for a version committed in a push: the push's own `now` to the millisecond, the earliest the real one can be. */
  private commitTime(): string {
    return new Date(this.now()).toISOString();
  }

  /** A part made or changed on another client (the website): the next version, its followers re-rendered. */
  putPart(row: { id?: string; name: string; text: string; creator?: string; role?: FakeItem['role']; creatorName?: string | null; visibility?: string; updatedAt?: string }): FakeItem {
    const updatedAt = row.updatedAt ?? new Date(this.now()).toISOString();
    const id = row.id ?? `PRT-${crypto.randomUUID()}`;
    const existing = this.parts.get(id);
    const item: FakeItem = existing ?? { id, clientId: id, updatedAt, name: row.name, creator: row.creator ?? FAKE_ACCOUNT, role: row.role ?? 'OWNER', creatorName: row.creatorName ?? null, visibility: row.visibility ?? 'private', versions: [] };
    item.name = row.name;
    item.updatedAt = updatedAt;
    item.versions.push({ name: row.name, text: row.text });
    this.parts.set(id, item);
    this.record('parts', id);
    this.rerenderFollowers(id);
    return item;
  }

  /** An instruction made or changed on another client: its blocks rendered here as its next version. Not `edited`: a part's deletion made it. */
  putInstruction(row: { id?: string; name: string; blocks: InstructionBlock[]; creator?: string; role?: FakeItem['role']; updatedAt?: string; edited?: boolean }): FakeItem {
    const id = row.id ?? `INS-${crypto.randomUUID()}`;
    const existing = this.instructions.get(id);
    const item: FakeItem = existing ?? { id, clientId: id, updatedAt: '', name: row.name, creator: row.creator ?? FAKE_ACCOUNT, role: row.role ?? 'OWNER', versions: [] };
    item.name = row.name;
    item.updatedAt = row.updatedAt ?? new Date(this.now()).toISOString();
    if (row.edited !== false) item.editedAt = item.updatedAt;
    item.versions.push(this.rendered(row.name, row.blocks));
    this.instructions.set(id, item);
    this.record('instructions', id);
    return item;
  }

  /** Deleted on another client: its tombstone is pulled. */
  deleteItem(table: 'parts' | 'instructions', id: string, deletedAt = new Date(this.now()).toISOString()): void {
    const item = (table === 'parts' ? this.parts : this.instructions).get(id);
    if (!item) return;
    item.deletedAt = deletedAt;
    item.updatedAt = deletedAt;
    this.record(table, id);
  }

  /** An instruction's latest text, as every reader gets it. */
  textOf(instructionId: string): string {
    const item = this.instructions.get(instructionId);
    return item ? String(latestOf(item).instruction) : '';
  }

  /** The published snapshot of blocks: the part each block renders (its pinned version, else its latest), the frozen texts, the text. */
  private rendered(name: string, blocks: InstructionBlock[]): Record<string, unknown> {
    const frozen: Record<string, FrozenPart> = {};
    for (const block of blocks) {
      if (block.type !== 'part') continue;
      const part = this.parts.get(block.partId);
      if (!part || part.deletedAt) continue;
      const version = block.version ?? part.versions.length;
      const at = part.versions[version - 1] as { name: string; text: string } | undefined;
      if (at) frozen[block.partId] = { name: at.name, version, text: at.text };
    }
    return { name, instruction: renderBlocks(blocks, frozen), blocks, frozen };
  }

  /** A part's new version re-rendered into every instruction that follows its latest (design rule 7). */
  private rerenderFollowers(partId: string): void {
    for (const item of this.instructions.values()) {
      if (item.deletedAt) continue;
      const latest = latestOf(item) as { name: string; blocks: InstructionBlock[]; frozen: Record<string, FrozenPart> };
      if (!latest.blocks.some((b) => b.type === 'part' && b.partId === partId && b.version === null)) continue;
      const next = this.rendered(item.name, latest.blocks);
      if ((next.frozen as Record<string, FrozenPart>)[partId]?.version === latest.frozen[partId]?.version) continue;
      item.versions.push(next);
      item.updatedAt = new Date(this.now()).toISOString();
      this.record('instructions', item.id);
    }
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
    if (url.pathname !== '/api/v1/sync/build' && !url.pathname.startsWith('/api/v1/tool-credentials') && url.pathname !== STORE_API_KEY_PATH) return reply(404, { code: 'NOT_FOUND' });
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const answer = this.respond({ method: req.method ?? 'GET', path: url.pathname, query: url.searchParams, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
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
  respond(request: { method: string; path?: string; query: URLSearchParams; headers: http.IncomingHttpHeaders; body: string }): { status: number; body: unknown } | null {
    const { method, query, headers, body: text } = request;
    if (!headers.authorization?.startsWith('Bearer ')) return { status: 401, body: { code: 'UNAUTHORIZED' } };
    if (request.path === '/api/v1/tool-credentials/sealing-key' && method === 'GET') return this.sealingKeyReply();
    if (request.path === '/api/v1/tool-credentials' && method === 'POST') return this.storeCredential(text);
    if (request.path === STORE_API_KEY_PATH && method === 'POST') return this.storeVendorKey(text);
    const version = /GenflowlyDesktop\/(\S+)/.exec(headers['user-agent'] ?? '')?.[1];
    if (this.minimumVersion && (!version || compareVersions(version, this.minimumVersion) < 0)) {
      return { status: 426, body: { code: 'DESKTOP_UPDATE_REQUIRED', params: { minimumVersion: this.minimumVersion } } };
    }
    if (method === 'GET') this.pulls.push({ since: query.get('since'), limit: Number(query.get('limit') ?? DEFAULT_LIMIT), settingsHash: query.get('settingsHash') });
    if (this.failures && this.failures.remaining > 0) {
      this.failures.remaining--;
      return { status: this.failures.status, body: this.failures.body ?? { code: 'FAILED' } };
    }
    if (method === 'GET') return { status: 200, body: this.pullPage(query.get('since'), Number(query.get('limit') ?? DEFAULT_LIMIT), query.get('settingsHash')) };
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
    // As the proxy does, or the Mac sends the same usage again and again.
    const usage = Array.isArray(body.usage) ? (body.usage as { seq: number }[]) : [];
    return { status: 200, body: { ...result, ...(usage.length > 0 && { usageSeq: Math.max(...usage.map(({ seq }) => seq)) }) } };
  }

  private applyPush(body: Record<string, unknown[]>): {
    cursor: string; partIds: Record<string, string>; instructionIds: Record<string, string>; agentIds: Record<string, string>; connectorIds: Record<string, string>;
    rejected: unknown[]; clamped: unknown[];
  } | { error: unknown } {
    const rows = (table: string) => (Array.isArray(body[table]) ? (body[table] as Record<string, unknown>[]) : []);
    for (const [table, prefix] of [['parts', 'PRT'], ['instructions', 'INS']] as const) {
      for (const row of rows(table)) {
        if (typeof row.id !== 'string' || !(UUID_V4.test(row.id) || isServerItemId(prefix, row.id))) return { error: { code: 'SYNC_BAD_ID', params: { table, id: String(row.id) } } };
      }
    }
    for (const table of ['agents', 'projects', 'conversations', 'pins', 'messages', 'tombstones']) {
      const shape = table === 'messages' ? UUID_ANY : UUID_V4;
      for (const row of rows(table).filter((r) => table !== 'tombstones' || !SETTINGS_TABLES.includes(String(r.table)))) {
        const serverForm = table === 'tombstones' && typeof row.id === 'string' && (isServerItemId('PRT', row.id) || isServerItemId('INS', row.id));
        if (typeof row.id !== 'string' || !(shape.test(row.id) || serverForm)) return { error: { code: 'SYNC_BAD_ID', params: { table, id: String(row.id) } } };
      }
    }
    // A job's id is the runner's (`job_<32 hex>`); the proxy checks none (validateIds), only that there is one.
    for (const job of rows('jobs')) {
      const id = (job.record as Record<string, unknown> | undefined)?.jobId;
      if (typeof id !== 'string' || !id.trim()) return { error: { code: 'SYNC_BAD_ID', params: { table: 'jobs', id: String(id) } } };
    }
    const rejected: unknown[] = [];
    const clamped: unknown[] = [];
    const agentIds: Record<string, string> = {};
    const partIds: Record<string, string> = {};
    const instructionIds: Record<string, string> = {};
    const limit = new Date(this.now() + CLOCK_AHEAD_MS).toISOString();
    const clamp = (table: string, row: Record<string, unknown>): string => {
      const updatedAt = String(row.updatedAt);
      if (!isAfter(updatedAt, limit)) return updatedAt;
      const taken = new Date(this.now()).toISOString();
      clamped.push({ table, id: row.id, updatedAt: taken });
      return taken;
    };
    const known = (table: Map<string, FakeItem>, id: string) => [...table.values()].find((item) => item.id === id || item.clientId === id);
    for (const row of rows('parts')) {
      const existing = known(this.parts, String(row.id));
      const snapshot = row.snapshot as { name?: unknown; text?: unknown } | undefined;
      if ((!existing && !UUID_V4.test(String(row.id))) || (existing && (existing.role === 'VIEW' || existing.deletedAt))) {
        rejected.push({ table: 'parts', id: row.id, code: 'SYNC_FORBIDDEN', params: { id: row.id, table: 'parts' } });
        continue;
      }
      if (typeof snapshot?.name !== 'string' || typeof snapshot.text !== 'string' || !snapshot.text.trim()) {
        rejected.push({ table: 'parts', id: row.id, code: 'SYNC_BAD_ROW', params: { table: 'parts', field: 'snapshot' } });
        continue;
      }
      const updatedAt = clamp('parts', row);
      const name = typeof row.name === 'string' ? row.name : snapshot.name;
      const serverId = existing?.id ?? `PRT-${crypto.randomUUID()}`;
      if (!existing) {
        this.parts.set(serverId, { id: serverId, clientId: String(row.id), updatedAt: this.commitTime(), name, creator: FAKE_ACCOUNT, role: 'OWNER', creatorName: null, visibility: 'private', versions: [{ name, text: snapshot.text }] });
        this.record('parts', serverId);
      } else if (isAfter(updatedAt, existing.updatedAt) && !(existing.name === name && latestOf(existing).text === snapshot.text)) {
        this.putPart({ id: existing.id, name, text: snapshot.text, updatedAt: this.commitTime() });
      }
      if (serverId !== row.id) partIds[String(row.id)] = serverId;
    }
    for (const row of rows('instructions')) {
      const existing = known(this.instructions, String(row.id));
      if ((!existing && !UUID_V4.test(String(row.id))) || (existing && (existing.role === 'VIEW' || existing.deletedAt))) {
        rejected.push({ table: 'instructions', id: row.id, code: 'SYNC_FORBIDDEN', params: { id: row.id, table: 'instructions' } });
        continue;
      }
      const raw = typeof row.snapshot === 'string' ? (JSON.parse(row.snapshot) as Record<string, unknown>) : (row.snapshot as Record<string, unknown> | undefined);
      const snapshot = raw && !Array.isArray(raw.blocks) && typeof raw.instruction === 'string' ? { ...raw, blocks: [{ type: 'text', text: raw.instruction }] } : raw;
      if (!Array.isArray(snapshot?.blocks)) {
        rejected.push({ table: 'instructions', id: row.id, code: 'SYNC_BAD_ROW', params: { table: 'instructions', field: 'snapshot' } });
        continue;
      }
      let pinnedPast = false;
      let unknownPart: string | null = null;
      const blocks = (snapshot.blocks as InstructionBlock[]).map((block): InstructionBlock => {
        if (block.type !== 'part') return block;
        const partId = partIds[block.partId] ?? block.partId;
        const part = known(this.parts, partId);
        if (!part || part.deletedAt) {
          unknownPart ??= block.partId;
          return block;
        }
        if (block.version !== null && block.version > part.versions.length) {
          pinnedPast = true;
          return { type: 'part', partId: part.id, version: part.versions.length };
        }
        return { type: 'part', partId: part.id, version: block.version };
      });
      if (unknownPart) {
        rejected.push({ table: 'instructions', id: row.id, code: 'SYNC_UNKNOWN_PART', params: { id: row.id, partId: unknownPart } });
        continue;
      }
      const updatedAt = clamp('instructions', row);
      const serverId = existing?.id ?? `INS-${crypto.randomUUID()}`;
      const name = typeof row.name === 'string' ? row.name : String(snapshot.name ?? '');
      const latest = existing ? (latestOf(existing) as { name: string; blocks: unknown }) : null;
      const same = !!latest && latest.name === name && JSON.stringify(latest.blocks) === JSON.stringify(blocks);
      if (!existing || (isAfter(updatedAt, existing.editedAt ?? existing.updatedAt) && !same)) {
        if (!existing) this.instructions.set(serverId, { id: serverId, clientId: String(row.id), updatedAt: '', name, creator: FAKE_ACCOUNT, role: 'OWNER', versions: [] });
        this.putInstruction({ id: serverId, name, blocks, updatedAt: this.commitTime() });
      }
      if (serverId !== row.id) instructionIds[String(row.id)] = serverId;
      if (pinnedPast) clamped.push({ table: 'instructions', id: row.id, updatedAt: new Date(this.now()).toISOString() });
    }
    const settings = new SettingsPush(this, rejected, clamped, agentIds);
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
      if (!existing || (isAfter(updatedAt, existing.updatedAt) && !existing.deletedAt)) {
        this.agents.set(serverId, { id: serverId, clientId: String(row.id), updatedAt: this.commitTime(), spec: { ...(row.spec as object), graphId: serverId } });
        this.record('agents', serverId);
      }
      agentIds[String(row.id)] = serverId;
    }
    for (const row of rows('tombstones')) {
      if (SETTINGS_TABLES.includes(String(row.table))) {
        settings.tombstone(String(row.table), String(row.id));
        continue;
      }
      if (row.table === 'parts' || row.table === 'instructions') {
        const items = row.table === 'parts' ? this.parts : this.instructions;
        const item = known(items, String(row.id));
        if (!item || item.deletedAt) continue;
        if (item.creator !== FAKE_ACCOUNT) {
          rejected.push({ table: 'tombstones', id: row.id, code: 'SYNC_FORBIDDEN', params: { id: row.id, table: row.table } });
          continue;
        }
        if (row.table === 'parts') {
          const placing = [...this.instructions.values()].filter((i) => !i.deletedAt && (latestOf(i).blocks as InstructionBlock[]).some((b) => b.type === 'part' && b.partId === item.id));
          const blocking = placing.filter((i) => i.creator !== FAKE_ACCOUNT);
          if (blocking.length) {
            rejected.push({ table: 'tombstones', id: row.id, code: 'PART_IN_USE', params: { names: blocking.map((i) => i.name).join(', '), count: String(placing.length), blocking: String(blocking.length) } });
            continue;
          }
          for (const own of placing) {
            const latest = latestOf(own) as { blocks: InstructionBlock[]; frozen: Record<string, FrozenPart> };
            this.putInstruction({ id: own.id, edited: false, name: own.name, blocks: latest.blocks.map((b): InstructionBlock => (b.type === 'part' && b.partId === item.id ? { type: 'text', text: latest.frozen[item.id]?.text ?? '' } : b)) });
          }
        }
        this.deleteItem(row.table, item.id, new Date(this.now()).toISOString());
        continue;
      }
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
      const refused = this.refuse.get(String(row.id));
      if (refused) {
        rejected.push({ table: 'conversations', id: row.id, code: refused });
        continue;
      }
      const existing = this.conversations.get(String(row.id));
      const space = row.space ?? 'build';
      const updatedAt = clamp('conversations', row);
      // A chat has no agent of its own, and a project the account doesn't have is none.
      let agentId = space === 'build' && typeof row.agentId === 'string' ? row.agentId : null;
      if (agentId && UUID_V4.test(agentId)) {
        agentId = agentIds[agentId] ?? [...this.agents.values()].find((a) => a.clientId === agentId || a.id === agentId)?.id ?? null;
        if (!agentId) {
          rejected.push({ table: 'conversations', id: row.id, code: 'SYNC_UNKNOWN_AGENT' });
          continue;
        }
      }
      const project = this.projects.get(String(row.projectId ?? ''));
      // The times are DynamoDB strings: compared as text.
      if (existing && (existing.deletedAt || existing.space !== space || existing.updatedAt >= updatedAt)) continue;
      const sent = Object.fromEntries(Object.entries({ lastReadAt: row.lastReadAt, lastReplyAt: row.lastReplyAt, agentId }).filter(([, value]) => value != null));
      this.conversations.set(String(row.id), {
        ...NEW_CONVERSATION, client: row.client ?? null, createdAt: row.createdAt, activityAt: updatedAt, space, ...existing, ...sent, id: String(row.id),
        title: String(row.title ?? '').slice(0, MAX_TITLE_LENGTH) || null, projectId: project && !project.deletedAt ? project.id : null, updatedAt,
        ...(space === 'chat' && { activityAt: this.commitTime() }),
      });
      this.record('conversations', String(row.id));
    }
    for (const row of rows('pins')) {
      const existing = this.conversations.get(String(row.id));
      const updatedAt = clamp('pins', row);
      if (!existing) {
        rejected.push({ table: 'pins', id: row.id, code: 'SYNC_UNKNOWN_CONVERSATION' });
        continue;
      }
      if (existing.deletedAt || existing.space !== (row.space ?? 'build') || String(existing.pinUpdatedAt ?? '') >= updatedAt) continue;
      this.conversations.set(String(row.id), { ...existing, pinnedAt: row.pinnedAt ?? null, pinUpdatedAt: updatedAt, ...(existing.space === 'chat' && { activityAt: this.commitTime() }) });
      this.record('conversations', String(row.id));
    }
    for (const row of rows('messages')) {
      if (this.messages.has(String(row.id))) continue;
      const chat = this.conversations.get(String(row.conversationId));
      if (!chat) {
        rejected.push({ table: 'messages', id: row.id, code: 'SYNC_UNKNOWN_CONVERSATION' });
        continue;
      }
      if (row.previousMessageId && !this.messages.has(String(row.previousMessageId))) {
        rejected.push({ table: 'messages', id: row.id, code: 'SYNC_UNKNOWN_PARENT' });
        continue;
      }
      const named = typeof row.instructionId === 'string' ? (instructionIds[row.instructionId] ?? row.instructionId) : null;
      const rest = Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'instructionId' && key !== 'instructionVersion'));
      const instruction = named && this.instructions.has(named) ? { instructionId: named, instructionVersion: row.instructionVersion === undefined ? null : String(row.instructionVersion) } : {};
      this.messages.set(String(row.id), { ...rest, ...instruction, sequence: this.sequenceFor(String(row.conversationId)) });
      this.record('messages', String(row.id));
      this.conversations.set(chat.id, { ...chat, activityAt: this.commitTime(), ...(chat.space === 'chat' && row.role === 'assistant' && { lastReplyAt: row.createdAt }) });
      this.record('conversations', chat.id);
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
      job.record = { ...job.record, ...record, ...(typeof record.instructionId === 'string' && { instructionId: instructionIds[record.instructionId] ?? record.instructionId }) };
      for (const event of events) if (Number(event.seq) === job.events.length + 1) job.events.push(event);
      if (Array.isArray(entry.diffChunks) && job.diff === null) job.diff = (entry.diffChunks as string[]).join('');
      this.jobs.set(jobId, job);
    }
    const deleted = (table: string) => new Set(rows('tombstones').filter((t) => t.table === table).map((t) => String(t.id)));
    const connectorsGone = deleted('connectors');
    const serversGone = deleted('localMcpServers');
    const preferencesGone = deleted('codingPreferences');
    for (const row of rows('connectors')) if (!connectorsGone.has(String(row.id))) settings.connector(row);
    for (const row of rows('localMcpServers')) if (!serversGone.has(String(row.id))) settings.localServer(row);
    for (const row of rows('macKeys')) settings.macKeys(row);
    for (const row of rows('codingPreferences')) if (!preferencesGone.has(`${typeof row.scope === 'string' ? row.scope : ''}#${typeof row.id === 'string' ? row.id : ''}`)) settings.preference(row);
    this.refusals.push(...(rejected as FakeSyncServer['refusals']));
    return { cursor: String(this.seq), partIds, instructionIds, agentIds, connectorIds: settings.connectorIds, rejected, clamped };
  }

  private pullPage(since: string | null, limitAsked: number, settingsHash: string | null): Record<string, unknown> {
    const limit = Math.min(Math.max(1, limitAsked || DEFAULT_LIMIT), MAX_LIMIT);
    const from = since ? Number(since) : 0;
    const due = this.changes.filter((c) => c.seq > from).slice(0, limit);
    const page: Record<string, unknown[]> = { conversations: [], messages: [], projects: [], pins: [], tombstones: [], agents: [], parts: [], instructions: [] };
    for (const change of due) {
      if (change.table === 'conversations') {
        const row = this.conversations.get(change.id)!;
        if (row.deletedAt) page.tombstones.push({ table: 'conversations', id: row.id, deletedAt: row.deletedAt });
        else {
          page.conversations.push(Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'pinUpdatedAt')));
          page.pins.push({ id: row.id, pinnedAt: row.pinnedAt ?? null, space: row.space, updatedAt: row.pinUpdatedAt ?? row.pinnedAt ?? row.createdAt });
        }
      } else if (change.table === 'projects') {
        const row = this.projects.get(change.id)!;
        if (row.deletedAt) page.tombstones.push({ table: 'projects', id: row.id, deletedAt: row.deletedAt });
        else page.projects.push(row);
      } else if (change.table === 'messages') {
        page.messages.push(this.messages.get(change.id)!);
      } else if (change.table === 'parts' || change.table === 'instructions') {
        const item = (change.table === 'parts' ? this.parts : this.instructions).get(change.id)!;
        if (item.deletedAt) page.tombstones.push({ table: change.table, id: item.id, deletedAt: item.deletedAt });
        else {
          page[change.table].push({
            id: item.id, clientId: item.clientId === item.id ? null : item.clientId, name: item.name, version: item.versions.length, role: item.role,
            creatorName: item.creatorName ?? null, updatedAt: item.updatedAt, snapshot: latestOf(item),
          });
        }
      } else if (change.table === 'agents') {
        const row = this.agents.get(change.id)!;
        if (row.deletedAt) page.tombstones.push({ table: 'agents', id: row.id, deletedAt: row.deletedAt });
        else page.agents.push({ id: row.id, clientId: row.clientId, updatedAt: row.updatedAt, spec: row.spec });
      }
    }
    const last = due.length ? due[due.length - 1].seq : from;
    const settings = this.settings();
    return { cursor: String(last), hasMore: this.changes.some((c) => c.seq > last), ...page, ...(settings.hash !== settingsHash && { settings }) };
  }

  // Settings: what another client (the website) does, and the snapshot.

  /** An mcp connector connected on the website (connectMcp), or changed there. */
  putMcpConnector(row: { name: string; url: string; label?: string; credentialRef?: string; headers?: Record<string, string>; tools: { name: string; description?: string }[]; updatedAt?: string }): FakeTool {
    const at = row.updatedAt ?? javaInstant(this.now());
    const tool: FakeTool = {
      name: row.name, provider: 'mcp', origin: 'manual', originRef: row.url, label: row.label ?? '', description: describedBy(row.label || labelFor(row.url), row.url, row.tools.length),
      credentialRef: row.credentialRef ?? '', url: row.url, headers: row.headers ?? {}, tools: row.tools.map((t) => ({ name: t.name, description: t.description ?? '' })),
      createdAt: this.tools.get(row.name)?.createdAt ?? at, updatedAt: at,
    };
    this.tools.set(row.name, tool);
    return tool;
  }

  /** A tool of another kind (a hand-written http tool), holding its name. */
  putTool(name: string): void {
    const at = javaInstant(this.now());
    this.tools.set(name, { name, provider: 'http', origin: 'manual', originRef: '', label: '', description: 'A hand-written tool.', credentialRef: '', createdAt: at, updatedAt: at });
  }

  /** A key saved on the website, sealed in the browser. */
  storeKey(toolType: string): void {
    this.keep(toolType, 'api_key', 'sealed:v1:website');
  }

  /** The very same sealed key again keeps its time; any other is another key. */
  private keep(toolType: string, authType: string, stored: string): void {
    if (this.toolCredentials.get(toolType)?.stored === stored) return;
    this.keySaves += 1;
    this.toolCredentials.set(toolType, { authType, stored, savedAt: new Date(this.now()).toISOString().replace('Z', `${String(this.keySaves).padStart(3, '0')}Z`) });
  }

  /** A Mac-run server added on another Mac or the website. */
  putLocalServer(row: Omit<FakeLocalServer, 'createdAt' | 'devices' | 'tools' | 'toolsReportedAt'> & Partial<FakeLocalServer>): FakeLocalServer {
    const server: FakeLocalServer = { tools: [], toolsReportedAt: null, devices: {}, createdAt: row.updatedAt, ...row };
    this.localServers.set(server.id, server);
    return server;
  }

  /** A connector removed on the website (DELETE /connectors/{id}): its rows, its key unless another tool row uses it, and the preferences' references. */
  removeConnector(id: string): boolean {
    const rows = this.connectorRows(id);
    if (!rows.length) return false;
    for (const row of rows) this.tools.delete(row.name);
    this.unreference({ kind: 'connector', id });
    const kept = new Set([...this.tools.values()].map((t) => t.credentialRef.trim()));
    for (const ref of new Set(rows.map((r) => r.credentialRef.trim()))) {
      if (ref && !kept.has(ref) && !BUILT_IN_TOOL_TYPES.includes(ref)) this.toolCredentials.delete(ref);
    }
    return true;
  }

  /** A Mac-run server removed: it goes, and every preference forgets it. */
  removeLocalServer(id: string): boolean {
    if (!this.localServers.delete(id)) return false;
    this.unreference({ kind: 'local', id });
    return true;
  }

  /** The rows the connector of this id is made of: an mcp one's row by name, or a spec's by its slug. */
  connectorRows(id: string): FakeTool[] {
    const mcp = this.tools.get(id);
    if (mcp?.provider === 'mcp') return [mcp];
    return [...this.tools.values()].filter((t) => isSpecGenerated(t) && slugFor(t.originRef.trim()) === id);
  }

  private unreference(ref: { kind: string; id: string }): void {
    for (const preference of this.preferences.values()) preference.mcpServers = preference.mcpServers.filter((s) => !(s.kind === ref.kind && s.id === ref.id));
  }

  /** What a key's toolType stores, opened with the sealing key's private half and the account's AAD; null when none is stored or it doesn't open. */
  openKey(customerId: string, toolType: string): unknown {
    const stored = this.toolCredentials.get(toolType)?.stored;
    if (!stored?.startsWith('sealed:v1:')) return null;
    try {
      const text = this.openSealed(JSON.parse(Buffer.from(stored.slice('sealed:v1:'.length), 'base64').toString('utf8')) as Sealed, sealingAad(customerId, toolType));
      return text === null ? null : JSON.parse(text);
    } catch {
      return null;
    }
  }

  /** The account's LLM key for a cloud vendor name, as the cloud engine would open it; null when none is stored or it doesn't open. */
  openVendorKey(customerId: string, aiVendor: string): string | null {
    const stored = this.vendorKeys.get(aiVendor);
    return stored ? this.openSealed(stored.sealed, vendorKeyAad(customerId, aiVendor)) : null;
  }

  /** A sealed text opened with the sealing key's private half under `aad`, as the cloud engine opens one; null when it doesn't open. */
  openSealed(sealed: Sealed, aad: Buffer): string | null {
    try {
      const aesKey = crypto.privateDecrypt({ key: sealingKeyPair().privateKey, padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, Buffer.from(sealed.wrappedKey, 'base64'));
      const data = Buffer.from(sealed.ciphertext, 'base64');
      const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, Buffer.from(sealed.iv, 'base64'));
      decipher.setAAD(aad);
      decipher.setAuthTag(data.subarray(data.length - 16));
      return Buffer.concat([decipher.update(data.subarray(0, data.length - 16)), decipher.final()]).toString('utf8');
    } catch {
      return null;
    }
  }

  /** The pull's settings snapshot (BuildSyncService.settings): each list in id order, and the SHA-256 of them all. */
  settings(): { hash: string; connectors: Record<string, unknown>[]; localMcpServers: Record<string, unknown>[]; codingPreferences: Record<string, unknown>[]; connectorKeys: Record<string, unknown>[] } {
    const keys = new Set(this.toolCredentials.keys());
    const tools = [...this.tools.values()];
    const mcp = tools.filter((t) => t.provider === 'mcp').map((t) => ({
      id: t.name, kind: 'mcp', label: t.label.trim() || labelFor(t.url ?? t.originRef) || t.name, ref: t.url ?? t.originRef, credentialRef: t.credentialRef,
      headers: t.headers ?? {}, tools: t.tools ?? [], updatedAt: t.updatedAt || t.createdAt, cloud: !t.credentialRef.trim() || keys.has(t.credentialRef),
    }));
    const groups = new Map<string, FakeTool[]>();
    for (const t of tools.filter(isSpecGenerated)) groups.set(t.originRef.trim(), [...(groups.get(t.originRef.trim()) ?? []), t]);
    const specs = [...groups].map(([ref, group]) => {
      const credentialRef = group.find((t) => t.credentialRef.trim())?.credentialRef ?? '';
      return {
        id: slugFor(ref), kind: 'openapi', label: labelFor(ref) || ref, ref, credentialRef,
        operations: [...group].sort((a, b) => (a.name < b.name ? -1 : 1)).map((t) => ({ name: t.name, description: t.description, parameters: t.parameters ?? null, request: t.request ?? null, responseTransform: t.responseTransform ?? null })),
        updatedAt: lastChange(group), cloud: !credentialRef.trim() || keys.has(credentialRef),
      };
    });
    const body = {
      connectors: [...mcp, ...specs].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
      localMcpServers: [...this.localServers.values()].sort((a, b) => (a.id < b.id ? -1 : 1)).map((server) => ({
        id: server.id, name: server.name, command: server.command, args: server.args, secretNames: server.secretNames, tools: server.tools.map((t) => ({ name: t.name, description: t.description })),
        toolsReportedAt: server.toolsReportedAt, updatedAt: server.updatedAt,
        macs: Object.entries(server.devices).map(([id, device]) => ({ id, name: device.name }))
          .sort((a, b) => (a.name.toLowerCase() < b.name.toLowerCase() ? -1 : a.name.toLowerCase() > b.name.toLowerCase() ? 1 : a.id < b.id ? -1 : 1)),
      })),
      codingPreferences: [...this.preferences.values()].sort((a, b) => (a.scope !== b.scope ? (a.scope < b.scope ? -1 : 1) : a.id < b.id ? -1 : 1))
        .map((p) => ({ scope: p.scope, id: p.id, level: p.level, mcpServers: p.mcpServers.map((m) => ({ kind: m.kind, id: m.id })), updatedAt: p.updatedAt || p.setAt })),
      connectorKeys: [...this.toolCredentials].filter(([ref]) => !BUILT_IN_TOOL_TYPES.includes(ref)).sort(([a], [b]) => (a < b ? -1 : 1)).map(([credentialRef, { savedAt }]) => ({ credentialRef, savedAt })),
    };
    return { hash: crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex'), ...body };
  }

  /** GET /api/v1/connectors (ConnectorsService.listConnectors): the remote ones with `cloud`, the Mac-run ones with the Macs holding their secrets, by label. */
  connectorList(): { connectors: Record<string, unknown>[] } {
    const snapshot = this.settings();
    const remote = snapshot.connectors.map((c) => {
      const rows = this.connectorRows(String(c.id));
      return {
        id: c.id, kind: c.kind, label: c.label, ref: c.ref, toolCount: c.kind === 'mcp' ? (c.tools as unknown[]).length : rows.length, credentialRef: c.credentialRef,
        connectedAt: rows.map((r) => r.createdAt).sort()[0] ?? '', cloud: c.cloud, macs: [],
      };
    });
    const locals = snapshot.localMcpServers.map((server) => ({
      id: server.id, kind: 'local', label: server.name, ref: [server.command, ...(server.args as string[])].join(' '), toolCount: (server.tools as unknown[]).length, credentialRef: '',
      connectedAt: this.localServers.get(String(server.id))!.createdAt, local: { ...server, createdAt: this.localServers.get(String(server.id))!.createdAt }, cloud: false, macs: server.macs,
    }));
    const label = (c: { label: unknown; id: unknown }) => String(c.label).toLowerCase();
    return { connectors: [...remote, ...locals].sort((a, b) => (label(a) !== label(b) ? (label(a) < label(b) ? -1 : 1) : String(a.id) < String(b.id) ? -1 : 1)) };
  }

  // The tool credential routes (ToolCredentialsActivity).

  private sealingKeyReply(): { status: number; body: unknown } {
    if (this.sealingUnavailable > 0) {
      this.sealingUnavailable--;
      return { status: 503, body: { code: 'KEY_SEALING_UNAVAILABLE' } };
    }
    const publicKey = sealingKeyPair().publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    return { status: 200, body: { keyId: this.staleKeyIds.shift() ?? this.sealingKeyId, algorithm: SEALING_ALGORITHM, publicKey, takesKnownSavedAt: true } };
  }

  private storeCredential(text: string): { status: number; body: unknown } {
    let body: { toolType?: unknown; authType?: unknown; credentials?: unknown; sealed?: Record<string, unknown>; knownSavedAt?: string } | null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    if (!body || typeof body.toolType !== 'string' || !body.toolType.trim()) return { status: 400, body: { code: 'INVALID_REQUEST' } };
    if (this.sealingUnavailable > 0) {
      this.sealingUnavailable--;
      return { status: 503, body: { code: 'KEY_SEALING_UNAVAILABLE' } };
    }
    const authType = typeof body.authType === 'string' ? body.authType : 'api_key';
    if (body.credentials !== undefined) {
      this.plainKeys.push(body);
      this.keep(body.toolType, authType, 'plain');
    } else {
      const sealed = body.sealed;
      const shape = this.sealedShape(sealed);
      if (shape) return shape;
      const stored = `sealed:v1:${Buffer.from(JSON.stringify(sealed)).toString('base64')}`;
      const now = this.toolCredentials.get(body.toolType);
      this.knownSavedAts.push(body.knownSavedAt);
      if (now && now.stored !== stored && body.knownSavedAt !== undefined && body.knownSavedAt !== now.savedAt) return { status: 409, body: { code: 'KEY_CHANGED_MEANWHILE', params: { name: body.toolType } } };
      this.keep(body.toolType, authType, stored);
    }
    const { savedAt } = this.toolCredentials.get(body.toolType)!;
    return { status: 200, body: { toolCredentialStatus: { toolType: body.toolType, authType, connected: true, connectedAt: javaInstant(this.now()), savedAt, settings: null } } };
  }

  /** `POST /store-api-key` as the proxy answers it since UA-635: a sealed key is kept as it came, a plain one is recorded as a leak. */
  private storeVendorKey(text: string): { status: number; body: unknown } {
    let body: { aiVendor?: unknown; apiKey?: unknown; sealed?: Record<string, unknown> } | null;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    if (!body || typeof body.aiVendor !== 'string' || !body.aiVendor.trim()) return { status: 400, body: { code: 'INVALID_REQUEST_FORMAT' } };
    if (body.apiKey !== undefined) {
      this.plainKeys.push(body);
      return { status: 200, body: { apiKeyStatus: { aiVendor: body.aiVendor, isAPIKeyValid: true, status: KEY_STATUS_VALID, updateSuccessful: true } } };
    }
    const shape = this.sealedShape(body.sealed);
    if (shape) return shape;
    this.vendorKeys.set(body.aiVendor, { sealed: body.sealed as unknown as Sealed, storedAt: javaInstant(this.now()) });
    return { status: 200, body: { apiKeyStatus: { aiVendor: body.aiVendor, isAPIKeyValid: true, status: KEY_STATUS_VALID, updateSuccessful: true } } };
  }

  /** The proxy's check of a `sealed` field's shape and key id: the refusal, or null when it passes. */
  private sealedShape(sealed: Record<string, unknown> | undefined): { status: number; body: unknown } | null {
    const bytes = (field: string) => (typeof sealed?.[field] === 'string' ? Buffer.from(sealed[field] as string, 'base64').length : -1);
    const bad = !sealed || sealed.v !== 1 ? 'v' : typeof sealed.keyId !== 'string' ? 'keyId' : bytes('wrappedKey') !== 512 ? 'wrappedKey' : bytes('iv') !== 12 ? 'iv'
      : bytes('ciphertext') < 17 || bytes('ciphertext') > 8192 ? 'ciphertext' : null;
    if (bad) return { status: 400, body: { code: 'KEY_SEALED_INVALID', params: { field: bad } } };
    if (sealed!.keyId !== this.sealingKeyId) return { status: 409, body: { code: 'KEY_SEALING_KEY_CHANGED' } };
    return null;
  }
}

function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((left[i] ?? 0) !== (right[i] ?? 0)) return (left[i] ?? 0) - (right[i] ?? 0);
  return 0;
}

const isSpecGenerated = (tool: FakeTool) => tool.provider !== 'mcp' && tool.origin === 'openapi' && !!tool.originRef.trim();
const lastChange = (rows: FakeTool[]): string => rows.map((r) => r.updatedAt).sort((a, b) => (instantOf(a) ?? 0) - (instantOf(b) ?? 0)).at(-1) ?? '';
const describedBy = (label: string, url: string, count: number) => `The ${label} tools, from the MCP server at ${labelFor(url) || url} (${count} approved ${count === 1 ? 'tool' : 'tools'}).`;
const stringOf = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const stringList = (value: unknown): string[] | null => (value === undefined || value === null ? [] : Array.isArray(value) && value.every((v) => typeof v === 'string') ? (value as string[]) : null);

/** One push's settings, as BuildSyncService applies them: each row's checks, last writer wins, the refusals and clamps in the reply. */
class SettingsPush {
  readonly connectorIds: Record<string, string> = {};
  private readonly now: number;

  constructor(private readonly server: FakeSyncServer, private readonly rejected: unknown[], private readonly clamped: unknown[], private readonly agentIds: Record<string, string>) {
    this.now = server.now();
  }

  private reject(table: string, id: string, code: string, params: Record<string, unknown> = {}): void {
    this.rejected.push({ table, id, code, params });
  }

  private badRow(table: string, id: string, field: string): null {
    this.reject(table, id, 'SYNC_BAD_ROW', { table, field });
    return null;
  }

  /** PushContext.clampedTime: an instant no later than 5 minutes past now, reported when clamped; null when it isn't one. */
  private time(table: string, id: string, value: unknown, report: boolean): string | null {
    const at = instantOf(value);
    if (at === null) return null;
    if (at <= this.now + CLOCK_AHEAD_MS) return javaInstant(at);
    if (report) this.clamped.push({ table, id, updatedAt: javaInstant(this.now) });
    return javaInstant(this.now);
  }

  private settle(table: string, id: string, work: () => void): void {
    try {
      work();
    } catch (error) {
      if (error instanceof Refusal) this.reject(table, id, error.code, error.params);
      else if (error instanceof ConnectorError) this.reject(table, id, error.code, error.params);
      else throw error;
    }
  }

  private wins = (pushed: string, stored: string | undefined) => {
    const at = instantOf(stored);
    return at === null || (instantOf(pushed) ?? 0) > at;
  };

  connector(row: Record<string, unknown>): void {
    const id = stringOf(row.id);
    if (!id || !id.trim() || id.length > MAX_SETTING_ID_LENGTH) return void this.badRow('connectors', stringOf(row.id) ?? '', 'id');
    const updatedAt = this.time('connectors', id, row.updatedAt, true);
    if (!updatedAt) return void this.badRow('connectors', id, 'updatedAt');
    const ref = stringOf(row.ref);
    if (ref === null) return void this.badRow('connectors', id, 'ref');
    const credentialRef = row.credentialRef === undefined || row.credentialRef === null ? '' : stringOf(row.credentialRef);
    if (credentialRef === null) return void this.badRow('connectors', id, 'credentialRef');
    let serverId: string | null = null;
    if (row.kind === 'mcp') {
      const headers = row.headers === undefined || row.headers === null ? {} : row.headers;
      if (typeof headers !== 'object' || Array.isArray(headers) || Object.values(headers).some((v) => typeof v !== 'string')) return void this.badRow('connectors', id, 'headers');
      const tools = row.tools === undefined || row.tools === null ? [] : row.tools;
      if (!Array.isArray(tools) || tools.some((t) => !t || typeof t !== 'object' || typeof (t as { name?: unknown }).name !== 'string'
        || ((t as { description?: unknown }).description !== undefined && typeof (t as { description?: unknown }).description !== 'string'))) return void this.badRow('connectors', id, 'tools');
      this.settle('connectors', id, () => {
        serverId = this.syncMcp(id, stringOf(row.label) ?? '', ref, credentialRef, headers as Record<string, string>, tools as Record<string, unknown>[], updatedAt);
      });
    } else if (row.kind === 'openapi') {
      const operations = row.operations === undefined || row.operations === null ? [] : row.operations;
      if (!Array.isArray(operations) || operations.some((op) => !op || typeof op !== 'object' || typeof (op as { name?: unknown }).name !== 'string')) return void this.badRow('connectors', id, 'operations');
      this.settle('connectors', id, () => {
        serverId = this.syncOpenApi(id, ref, credentialRef, operations as Record<string, unknown>[], updatedAt);
      });
    } else {
      return void this.badRow('connectors', id, 'kind');
    }
    if (serverId !== null && serverId !== id) this.connectorIds[id] = serverId;
  }

  /** ConnectorsService.availableName: the name, or the first free variant (or the one already holding this url). */
  private availableName(derived: string, url: string): string {
    const same = (tool: FakeTool) => tool.originRef.trim() === url || tool.url === url;
    const existing = this.server.tools.get(derived);
    if (!existing || same(existing)) return derived;
    for (let suffix = 2; suffix <= 99; suffix++) {
      const candidate = `${derived.slice(0, 60)}_${suffix}`;
      if (!NAME_SHAPE.test(candidate)) continue;
      const taken = this.server.tools.get(candidate);
      if (!taken || same(taken)) return candidate;
    }
    throw new Refusal('CONNECTOR_NAME_TAKEN', { name: derived });
  }

  private syncMcp(id: string, label: string, serverUrl: string, credentialRef: string, headers: Record<string, string>, tools: Record<string, unknown>[], updatedAt: string): string {
    const url = serverUrl.trim();
    if (!url) throw new Refusal('CONNECTOR_MCP_CONNECT_URL_MISSING');
    for (const [header, value] of Object.entries(headers)) if (holdsPlainSecret(header, value)) throw new Refusal('CONNECTOR_HEADER_PLAIN_TEXT_KEY', { header });
    if (!tools.length) throw new Refusal('CONNECTOR_MCP_NO_TOOLS_APPROVED');
    const shown = label.trim() || labelFor(url);
    const name = this.availableName(NAME_SHAPE.test(id) ? id : connectorNameFrom(shown, url), url);
    if (!url.startsWith('https://')) throw new Refusal('TOOL_MCP_URL_NOT_HTTPS');
    if (url.includes('{{')) throw new Refusal('TOOL_MCP_URL_HAS_PLACEHOLDER');
    const existing = this.server.tools.get(name);
    if (!existing || this.wins(updatedAt, existing.updatedAt)) {
      const manifest = tools.map((t) => ({ name: t.name, description: typeof t.description === 'string' ? t.description : '', ...(t.inputSchema !== undefined && t.inputSchema !== null && { inputSchema: t.inputSchema }) }));
      const next: FakeTool = {
        name, provider: 'mcp', origin: 'manual', originRef: url, label: label.trim(), description: describedBy(shown, url, tools.length), credentialRef: credentialRef.trim(),
        url, headers, tools: manifest, createdAt: existing?.createdAt ?? updatedAt, updatedAt,
      };
      const same = existing && JSON.stringify({ ...existing, createdAt: '', updatedAt: '' }) === JSON.stringify({ ...next, createdAt: '', updatedAt: '' });
      if (!same) this.server.tools.set(name, next);
    }
    return name;
  }

  private syncOpenApi(id: string, specUrl: string, credentialRef: string, operations: Record<string, unknown>[], updatedAt: string): string {
    const url = specUrl.trim();
    const known = new Set(['name', 'description', 'method', 'path', 'parameters', 'request', 'responseTransform', 'warnings']);
    const imported = importOperations(url, credentialRef.trim(), operations.map((op) => Object.fromEntries(Object.entries(op).filter(([key]) => known.has(key)))));
    const group = [...this.server.tools.values()].filter((t) => isSpecGenerated(t) && t.originRef.trim() === url);
    const serverId = slugFor(url);
    if (group.length && !this.wins(updatedAt, lastChange(group))) return serverId;
    const others = new Set([...this.server.tools.values()].filter((t) => !group.includes(t)).map((t) => t.name));
    const taken = imported.rows.find((r) => others.has(r.name));
    if (taken) throw new Refusal('SYNC_TOOL_NAME_TAKEN', { id, name: taken.name });
    const parse = (text: string) => (text ? JSON.parse(text) : undefined);
    for (const row of imported.rows) {
      const existing = group.find((t) => t.name === row.name);
      const next: FakeTool = {
        name: row.name, provider: 'http', origin: 'openapi', originRef: url, label: '', description: row.description, credentialRef: row.credentialRef,
        parameters: parse(row.parameters), request: parse(row.request), responseTransform: parse(row.responseTransform), createdAt: existing?.createdAt ?? updatedAt, updatedAt,
      };
      const same = existing && JSON.stringify({ ...existing, createdAt: '', updatedAt: '' }) === JSON.stringify({ ...next, createdAt: '', updatedAt: '' });
      if (!same) this.server.tools.set(row.name, next);
    }
    const pushed = new Set(imported.rows.map((r) => r.name));
    for (const t of group) if (!pushed.has(t.name)) this.server.tools.delete(t.name);
    return serverId;
  }

  localServer(row: Record<string, unknown>): void {
    const id = stringOf(row.id);
    if (!id || !LOCAL_SERVER_ID.test(id)) return void this.badRow('localMcpServers', stringOf(row.id) ?? '', 'id');
    const updatedAt = this.time('localMcpServers', id, row.updatedAt, true);
    if (!updatedAt) return void this.badRow('localMcpServers', id, 'updatedAt');
    const name = stringOf(row.name);
    if (name === null) return void this.badRow('localMcpServers', id, 'name');
    const command = stringOf(row.command);
    if (command === null) return void this.badRow('localMcpServers', id, 'command');
    const args = stringList(row.args);
    if (!args) return void this.badRow('localMcpServers', id, 'args');
    const secretNames = stringList(row.secretNames);
    if (!secretNames) return void this.badRow('localMcpServers', id, 'secretNames');
    const tools = row.tools === undefined || row.tools === null ? [] : row.tools;
    if (!Array.isArray(tools) || tools.some((t) => !t || typeof t !== 'object' || typeof (t as { name?: unknown }).name !== 'string'
      || ![undefined, null].includes((t as { description?: unknown }).description as null) && typeof (t as { description?: unknown }).description !== 'string')) return void this.badRow('localMcpServers', id, 'tools');
    const reportedAt = this.time('localMcpServers', id, row.toolsReportedAt, false);
    this.settle('localMcpServers', id, () => {
      const valid = validatedServer(name, command, args, secretNames);
      if (tools.length > 500 || (tools as { name: string }[]).some((t) => !t.name.trim() || t.name.length > 200)) throw new Refusal('LOCAL_MCP_SERVER_TOOLS_INVALID');
      const clean = (tools as { name: string; description?: string | null }[]).map((t) => ({ name: t.name.trim(), description: typeof t.description === 'string' ? t.description.slice(0, 2_000) : null }));
      const old = this.server.localServers.get(id);
      if (old && !this.wins(updatedAt, old.updatedAt)) return;
      if ([...this.server.localServers.values()].some((s) => s.id !== id && s.name.toLowerCase() === valid.name.toLowerCase())) throw new Refusal('LOCAL_MCP_SERVER_NAME_TAKEN', { name: valid.name });
      this.server.localServers.set(id, {
        id, ...valid, tools: clean, toolsReportedAt: reportedAt, createdAt: old?.createdAt || updatedAt, updatedAt, devices: old?.devices ?? {},
      });
    });
  }

  macKeys(row: Record<string, unknown>): void {
    const deviceId = stringOf(row.deviceId);
    if (!deviceId || !RUNNER_ID.test(deviceId)) return void this.badRow('macKeys', stringOf(row.deviceId) ?? '', 'deviceId');
    const name = stringOf(row.deviceName)?.trim();
    if (!name || name.length > MAX_DEVICE_NAME_LENGTH) return void this.badRow('macKeys', deviceId, 'deviceName');
    const held = stringList(row.localMcpServers);
    if (!held) return void this.badRow('macKeys', deviceId, 'localMcpServers');
    for (const server of this.server.localServers.values()) {
      const known = server.devices[deviceId];
      if (held.includes(server.id) && known?.name !== name) server.devices[deviceId] = { name, at: javaInstant(this.now) };
      else if (!held.includes(server.id) && known) delete server.devices[deviceId];
    }
  }

  /** An agent's Mac id is the agent the server made from it. */
  private target(scope: string, id: string): string {
    if (scope !== 'agent' || !UUID_V4.test(id)) return id;
    return this.agentIds[id] ?? [...this.server.agents.values()].find((a) => a.clientId === id)?.id ?? id;
  }

  preference(row: Record<string, unknown>): void {
    const key = `${stringOf(row.scope) ?? ''}#${stringOf(row.id) ?? ''}`;
    const scope = stringOf(row.scope);
    if (scope === null) return void this.badRow('codingPreferences', key, 'scope');
    const target = stringOf(row.id);
    if (!target || !target.trim()) return void this.badRow('codingPreferences', key, 'id');
    const updatedAt = this.time('codingPreferences', key, row.updatedAt, true);
    if (!updatedAt) return void this.badRow('codingPreferences', key, 'updatedAt');
    const level = stringOf(row.level);
    if (level === null) return void this.badRow('codingPreferences', key, 'level');
    const servers = row.mcpServers === undefined || row.mcpServers === null ? [] : row.mcpServers;
    if (!Array.isArray(servers) || servers.some((s) => !s || typeof s !== 'object' || typeof (s as { kind?: unknown }).kind !== 'string' || typeof (s as { id?: unknown }).id !== 'string')) {
      return void this.badRow('codingPreferences', key, 'mcpServers');
    }
    const id = SCOPES.includes(scope) ? this.target(scope, target) : target;
    const allowed = (servers as { kind: string; id: string }[]).map((s) => (s.kind === 'connector' ? { kind: s.kind, id: this.connectorIds[s.id] ?? s.id } : { kind: s.kind, id: s.id }));
    this.settle('codingPreferences', key, () => {
      if (!SCOPES.includes(scope)) throw new Refusal('CODING_PREFERENCE_SCOPE_INVALID', { scope });
      if (!LEVELS.includes(level)) throw new Refusal('CODING_PREFERENCE_LEVEL_INVALID', { level });
      if (scope === 'chat' && (!this.server.conversations.get(id) || this.server.conversations.get(id)!.deletedAt)) throw new Refusal('CONVERSATION_NOT_FOUND');
      if (scope === 'project' && (!this.server.projects.get(id) || this.server.projects.get(id)!.deletedAt)) throw new Refusal('PROJECT_NOT_FOUND');
      if (scope === 'agent' && !this.server.agents.has(id)) throw new Refusal('AGENT_GRAPH_NOT_FOUND', { graphId: id });
      const old = this.server.preferences.get(`${scope}#${id}`);
      if (old && !this.wins(updatedAt, old.updatedAt || old.setAt)) return;
      const distinct = allowed.filter((s, i) => allowed.findIndex((o) => o.kind === s.kind && o.id === s.id) === i);
      const odd = distinct.find((s) => s.kind !== 'connector' && s.kind !== 'local');
      if (odd) throw new Refusal('CODING_MCP_SERVER_KIND_INVALID', { kind: odd.kind });
      const missing = distinct.find((s) => (s.kind === 'local' ? !this.server.localServers.has(s.id) : this.server.tools.get(s.id)?.provider !== 'mcp'));
      if (missing) throw new Refusal('CODING_MCP_SERVER_NOT_FOUND', { id: missing.id });
      this.server.preferences.set(`${scope}#${id}`, { scope, id, level, mcpServers: distinct, setAt: updatedAt, updatedAt });
    });
  }

  /** A tombstone of a settings table: a row that doesn't exist is ignored. */
  tombstone(table: string, id: string): void {
    if (table === 'connectors') {
      this.server.removeConnector(id);
    } else if (table === 'localMcpServers') {
      this.server.removeLocalServer(id);
    } else {
      const at = id.indexOf('#');
      const scope = at > 0 ? id.slice(0, at) : '';
      const target = at >= 0 ? id.slice(at + 1) : '';
      if (!SCOPES.includes(scope) || !target) return void this.reject('tombstones', id, 'SYNC_BAD_ROW', { table: 'tombstones', field: 'id' });
      this.server.preferences.delete(`${scope}#${this.target(scope, target)}`);
    }
  }
}

/** LocalMcpServerService.validated: the route's checks, in its order. */
function validatedServer(rawName: string, rawCommand: string, args: string[], rawSecretNames: string[]): { name: string; command: string; args: string[]; secretNames: string[] } {
  const name = rawName.trim();
  if (name.length < 1 || name.length > 64) throw new Refusal('LOCAL_MCP_SERVER_NAME_INVALID');
  const command = rawCommand.trim();
  if (command.length < 1 || command.length > 1_000) throw new Refusal('LOCAL_MCP_SERVER_COMMAND_INVALID');
  if (args.length > 64 || args.some((a) => a.length > 1_000)) throw new Refusal('LOCAL_MCP_SERVER_ARGS_INVALID');
  if (args.some((a) => holdsPlainSecret('', a))) throw new Refusal('LOCAL_MCP_SERVER_ARG_SECRET');
  const secretNames = [...new Set(rawSecretNames.map((n) => n.trim()))];
  if (secretNames.length > 32 || secretNames.some((n) => !SECRET_NAME.test(n))) throw new Refusal('LOCAL_MCP_SERVER_SECRET_NAME_INVALID');
  return { name, command, args, secretNames };
}
