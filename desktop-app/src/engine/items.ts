import type { CloudKey } from '../connectors/keys';
import { pickInstruction, type PickedInstruction } from '../facade/handlers/instructions';
import type { BuildStore, CodingPreference, CodingScope, LocalMcpServer, McpServerRef, Partition, StoredConnector } from '../store/buildStore';
import { LOCAL_PARTITION } from '../store/buildStore';
import type { EngineReply, EngineRequest } from './unixHttp';

/** A learned memory as the recall tools read it (UA-619): the engine's CustomerMemory, cut to what a run may see. */
export interface RecalledMemory {
  id: string;
  text: string;
  /** The memory's category when it has one, else its kind in lower case ("episodic"). */
  about: string;
  createdAt: string | null;
}

/** A saved level and its allowed servers, as a run resolves them (BuildStore.resolvePreference). */
export type ResolvedPreference = ReturnType<BuildStore['resolvePreference']>;
export type SavedPreference = Pick<CodingPreference, 'scope' | 'id' | 'level' | 'mcpServers' | 'setBy' | 'setAt'>;

/**
 * Where the runs on this Mac read the Mac-run servers, the remote connectors and the coding
 * preferences (UA-613, UA-614): the Build store while no engine runs, the engine sidecar's item
 * layer while it does. The reads are synchronous over what `load` last fetched for the partition;
 * every async caller (a job's start, an MCP call, a gateway call) loads first. The learned
 * memories (UA-619) are the engine's alone and are read as asked: the Build store holds none.
 */
export interface ItemSource {
  load(partition: Partition): Promise<void>;
  connector(partition: Partition, id: string): StoredConnector | null;
  /** The partition's remote connectors. */
  connectors(partition: Partition): StoredConnector[];
  localServer(partition: Partition, id: string): LocalMcpServer | null;
  preference(partition: Partition, scope: CodingScope, id: string): Pick<CodingPreference, 'level' | 'mcpServers'> | null;
  resolvePreference(partition: Partition, query: { conversationId?: string | null; agentId?: string | null; testRun?: boolean }): ResolvedPreference;
  savePreference(partition: Partition, input: { scope: CodingScope; id: string; level: string; mcpServers?: McpServerRef[] }): Promise<SavedPreference>;
  /** A published version of an instruction the partition has, its parts' text in place; null when it has none such. Rejects when it could not be read. */
  instruction(partition: Partition, id: string, version: string): Promise<PickedInstruction | null>;
  /** The partition's memories that match, best first, at most `limit`. Rejects when they could not be searched. */
  memories(partition: Partition, query: string, limit: number): Promise<RecalledMemory[]>;
  memory(partition: Partition, id: string): Promise<RecalledMemory | null>;
}

/** What is done with a partition's connectors as they were read, before whoever loaded them goes on. */
export type AfterLoad = (partition: Partition, connectors: readonly StoredConnector[]) => Promise<void>;

/** The Build store as an item source: nothing to load, and no memories. */
export function storeItems(store: BuildStore, afterLoad?: AfterLoad): ItemSource {
  return {
    memories: async () => [],
    instruction: async (partition, id, version) => {
      const picked = pickInstruction(store, partition, id, version);
      return picked instanceof Response ? null : picked;
    },
    memory: async () => null,
    load: async (partition) => { await afterLoad?.(partition, store.connectors(partition)); },
    connector: (partition, id) => store.connector(partition, id),
    connectors: (partition) => store.connectors(partition),
    localServer: (partition, id) => store.localServer(partition, id),
    preference: (partition, scope, id) => store.preference(partition, scope, id),
    resolvePreference: (partition, query) => store.resolvePreference(partition, query),
    savePreference: async (partition, input) => store.savePreference(partition, input),
  };
}

/** The Build store until the engine runs, then the engine (main.ts switches it once the sidecar exists). */
export class SwitchedItems implements ItemSource {
  constructor(private current: ItemSource) {}

  use(next: ItemSource): void {
    this.current = next;
  }

  load(partition: Partition): Promise<void> { return this.current.load(partition); }
  connector(partition: Partition, id: string): StoredConnector | null { return this.current.connector(partition, id); }
  connectors(partition: Partition): StoredConnector[] { return this.current.connectors(partition); }
  localServer(partition: Partition, id: string): LocalMcpServer | null { return this.current.localServer(partition, id); }
  preference(partition: Partition, scope: CodingScope, id: string) { return this.current.preference(partition, scope, id); }
  resolvePreference(partition: Partition, query: Parameters<ItemSource['resolvePreference']>[1]): ResolvedPreference { return this.current.resolvePreference(partition, query); }
  savePreference(partition: Partition, input: Parameters<ItemSource['savePreference']>[1]): Promise<SavedPreference> { return this.current.savePreference(partition, input); }
  instruction(partition: Partition, id: string, version: string): Promise<PickedInstruction | null> { return this.current.instruction(partition, id, version); }
  memories(partition: Partition, query: string, limit: number): Promise<RecalledMemory[]> { return this.current.memories(partition, query, limit); }
  memory(partition: Partition, id: string): Promise<RecalledMemory | null> { return this.current.memory(partition, id); }
}

/** A remote connector as `/connectors` names it. */
export type ListedConnector = Pick<StoredConnector, 'id' | 'label' | 'ref' | 'credentialRef'>;

interface Snapshot {
  connectors: Map<string, StoredConnector>;
  /** All of them, one that lacks what a call needs among them. */
  listed: readonly ListedConnector[];
  servers: LocalMcpServer[];
  preferences: Map<string, { level: string; mcpServers: McpServerRef[] }>;
  /** The connector keys the cloud has, by name; null where that isn't known. */
  cloudKeys: ReadonlyMap<string, CloudKey> | null;
}

const EMPTY: Snapshot = { connectors: new Map(), listed: [], servers: [], preferences: new Map(), cloudKeys: null };

type Row = Record<string, unknown>;
const isString = (value: unknown): value is string => typeof value === 'string';
const parsed = (value: unknown): unknown => {
  if (!isString(value) || !value) return value ?? null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};
const refsOf = (value: unknown): McpServerRef[] => (Array.isArray(value) ? value : [])
  .filter((r): r is McpServerRef => !!r && (r.kind === 'connector' || r.kind === 'local') && isString(r.id));

const cloudKeysFrom = (value: unknown): ReadonlyMap<string, CloudKey> | null => (value && typeof value === 'object'
  ? new Map(Object.entries(value).filter((entry): entry is [string, CloudKey] => isString(entry[1]) && !!entry[1])) : null);

/** A Mac-run server as the item layer lists it (LocalMcpServer). */
function serverFrom(partition: Partition, row: Row): LocalMcpServer | null {
  if (!isString(row.id) || !isString(row.command)) return null;
  const secretNames = Array.isArray(row.secretNames) ? row.secretNames.filter(isString) : [];
  return {
    id: row.id,
    accountId: partition,
    name: isString(row.name) ? row.name : row.id,
    command: row.command,
    args: Array.isArray(row.args) ? row.args.filter(isString) : [],
    secretNames,
    tools: (Array.isArray(row.tools) ? row.tools : []).filter((t): t is { name: string; description?: string | null } => !!t && isString(t.name)),
    toolsReportedAt: isString(row.toolsReportedAt) ? row.toolsReportedAt : null,
    macs: Array.isArray(row.macs) ? row.macs.filter((m): m is { id: string; name: string } => !!m && isString(m.id) && isString(m.name)) : [],
    askBeforeAgentUse: row.askBeforeAgentUse !== false,
    createdAt: isString(row.createdAt) ? row.createdAt : '',
    updatedAt: isString(row.updatedAt) ? row.updatedAt : '',
  };
}

/**
 * The remote connectors from the item layer's two lists: `/connectors` names each (its id, kind,
 * address and key), `/tools` holds what a call needs (an MCP server's headers and approved tools, an
 * OpenAPI spec's operations).
 */
function connectorsFrom(partition: Partition, listed: Row[], tools: Row[]): Pick<Snapshot, 'connectors' | 'listed'> {
  const out = new Map<string, StoredConnector>();
  const all: ListedConnector[] = [];
  for (const entry of listed) {
    if (!isString(entry.id) || (entry.kind !== 'mcp' && entry.kind !== 'openapi')) continue;
    const ref = isString(entry.ref) ? entry.ref : '';
    // `cloud` is what the last synced settings snapshot said: whether the cloud holds the connector's key (hosts/mac/sync/settings.py).
    const base = { id: entry.id, accountId: partition, kind: entry.kind, label: isString(entry.label) ? entry.label : entry.id, ref, credentialRef: isString(entry.credentialRef) ? entry.credentialRef : '', inCloud: entry.cloud === true, createdAt: isString(entry.connectedAt) ? entry.connectedAt : '' } as const;
    all.push(base);
    if (entry.kind === 'mcp') {
      const row = tools.find((t) => t.name === entry.id && t.provider === 'mcp');
      if (!row) continue;
      const request = parsed(row.request) as { headers?: unknown } | null;
      const headers = request?.headers && typeof request.headers === 'object' ? Object.fromEntries(Object.entries(request.headers as Row).filter((e): e is [string, string] => isString(e[1]))) : {};
      const approved = parsed(row.discoveredTools);
      out.set(entry.id, { ...base, headers, tools: Array.isArray(approved) ? approved.filter((t) => t && isString(t.name)) : [], operations: [], updatedAt: isString(row.updatedAt) ? row.updatedAt : '' });
    } else {
      const operations = tools.filter((t) => t.origin === 'openapi' && t.originRef === ref);
      if (!operations.length) continue;
      out.set(entry.id, { ...base, headers: {}, tools: [], operations, updatedAt: '' });
    }
  }
  return { connectors: out, listed: all };
}

/** A memory as the engine's search lists it (`/search?types=memory`: `key`, `title` the text, `snippet` its category or kind) or `/memories/{id}` answers it. */
function memoryFrom(row: Row | null): RecalledMemory | null {
  if (!row) return null;
  const id = isString(row.key) ? row.key : isString(row.memoryId) ? row.memoryId : null;
  const text = isString(row.title) ? row.title : isString(row.text) ? row.text : '';
  if (!id || !text) return null;
  const about = isString(row.snippet) ? row.snippet : isString(row.category) && row.category ? row.category : String(row.kind ?? 'episodic').toLowerCase();
  return { id, text, about, createdAt: isString(row.createdAt) ? row.createdAt : null };
}

/**
 * The engine sidecar's item layer as an item source (UA-613, UA-614): `load` reads the partition's
 * connectors, tools, Mac-run servers and coding preferences over the api socket, as the app (the
 * partition's X-Identity); concurrent loads of a partition share one. A sidecar that can't answer
 * keeps what was read last.
 */
export class EngineItems implements ItemSource {
  private readonly snapshots = new Map<Partition, Snapshot>();
  private readonly loading = new Map<Partition, Promise<boolean>>();

  constructor(private readonly request: (request: EngineRequest) => Promise<EngineReply>, private readonly afterLoad?: AfterLoad) {}

  private headers(partition: Partition, json = false): Record<string, string> {
    const identity = partition === LOCAL_PARTITION ? { mode: 'local', partition, user: null } : { mode: 'cached', partition, user: null };
    return { 'x-identity': JSON.stringify(identity), ...(json && { 'content-type': 'application/json' }) };
  }

  private async get(partition: Partition, path: string, root = '/api/v1'): Promise<Row | null> {
    const reply = await this.request({ method: 'GET', path: `${root}${path}`, headers: this.headers(partition), partition, timeoutMs: 10_000 });
    if (reply.status !== 200) return null;
    const body: unknown = JSON.parse(reply.body.toString('utf8'));
    return body && typeof body === 'object' ? (body as Row) : null;
  }

  async load(partition: Partition): Promise<void> {
    await this.refresh(partition);
  }

  /** The partition's connectors as they are now, never as they were read before; null while the sidecar can't say. */
  async connectorsNow(partition: Partition): Promise<readonly ListedConnector[] | null> {
    await this.loading.get(partition);
    return (await this.refresh(partition)) ? this.snapshot(partition).listed : null;
  }

  /** Whether they could be read. */
  private refresh(partition: Partition): Promise<boolean> {
    const running = this.loading.get(partition);
    if (running) return running;
    const next = (async () => {
      try {
        const [listed, tools, servers, preferences, cloud] = await Promise.all([
          ...['/connectors', '/tools', '/local-mcp-servers', '/coding-preferences'].map((path) => this.get(partition, path)),
          partition === LOCAL_PARTITION ? null : this.get(partition, `/${encodeURIComponent(partition)}/connector-keys`, '/engine/partitions'),
        ]);
        if (!listed || !tools || !servers || !preferences) return false;
        const rows = (value: unknown): Row[] => (Array.isArray(value) ? value.filter((r): r is Row => !!r && typeof r === 'object') : []);
        this.snapshots.set(partition, {
          ...connectorsFrom(partition, rows(listed.connectors), rows(tools.tools)),
          cloudKeys: cloudKeysFrom(cloud?.connectorKeys),
          servers: rows(servers.servers).map((row) => serverFrom(partition, row)).filter((s): s is LocalMcpServer => s !== null),
          preferences: new Map(rows(preferences.preferences).filter((p) => isString(p.scope) && isString(p.id) && isString(p.level))
            .map((p) => [`${p.scope}#${p.id}`, { level: p.level as string, mcpServers: refsOf(p.mcpServers) }])),
        });
        await this.afterLoad?.(partition, this.connectors(partition));
        return true;
      } catch {
        // The sidecar is restarting: the runs read what was loaded last.
        return false;
      } finally {
        this.loading.delete(partition);
      }
    })();
    this.loading.set(partition, next);
    return next;
  }

  private snapshot(partition: Partition): Snapshot {
    return this.snapshots.get(partition) ?? EMPTY;
  }

  connector(partition: Partition, id: string): StoredConnector | null {
    return this.snapshot(partition).connectors.get(id) ?? null;
  }

  /** Whether the partition's items were ever read: before that, a connector it doesn't know may still exist. */
  loaded(partition: Partition): boolean {
    return this.snapshots.has(partition);
  }

  /** The connector keys the cloud has for the partition as the last sync said, as last loaded; null where that isn't known. */
  cloudKeys(partition: Partition): ReadonlyMap<string, CloudKey> | null {
    return this.snapshot(partition).cloudKeys;
  }

  /** The partition's remote connectors as last loaded. */
  connectors(partition: Partition): StoredConnector[] {
    return [...this.snapshot(partition).connectors.values()];
  }

  localServer(partition: Partition, id: string): LocalMcpServer | null {
    return this.snapshot(partition).servers.find((s) => s.id === id) ?? null;
  }

  preference(partition: Partition, scope: CodingScope, id: string) {
    return this.snapshot(partition).preferences.get(`${scope}#${id}`) ?? null;
  }

  /** A read the sidecar can't answer (restarting) is no memories, never a failed tool call. */
  private async read(partition: Partition, path: string): Promise<Row | null> {
    try {
      return await this.get(partition, path);
    } catch {
      return null;
    }
  }

  async instruction(partition: Partition, id: string, version: string): Promise<PickedInstruction | null> {
    const found = await this.get(partition, `/instruction/version?instructionId=${encodeURIComponent(id)}&version=${encodeURIComponent(version)}`);
    if (!found || !isString(found.instruction)) return null;
    return { id, name: isString(found.name) ? found.name : '', version, text: found.instruction };
  }

  async memories(partition: Partition, query: string, limit: number): Promise<RecalledMemory[]> {
    const found = await this.get(partition, `/search?q=${encodeURIComponent(query)}&types=memory&limit=${Math.max(1, Math.floor(limit))}`);
    // The caller says that the search failed; without an answer nothing is known of what there is.
    if (!found) throw new Error('The memories could not be searched.');
    const rows = Array.isArray(found.results) ? found.results : [];
    return rows.filter((r): r is Row => !!r && typeof r === 'object' && r.type === 'memory').map(memoryFrom).filter((m): m is RecalledMemory => m !== null);
  }

  async memory(partition: Partition, id: string): Promise<RecalledMemory | null> {
    const found = await this.read(partition, `/memories/${encodeURIComponent(id)}`);
    const row = found?.memory;
    return memoryFrom(row && typeof row === 'object' ? (row as Row) : null);
  }

  /** As the Build store resolves it; the conversation's project is the job's to name (jobFrom). */
  resolvePreference(partition: Partition, query: { conversationId?: string | null; agentId?: string | null; testRun?: boolean }): ResolvedPreference {
    if (query.testRun || !query.conversationId) {
      const agent = query.agentId ? this.preference(partition, 'agent', query.agentId) : null;
      return { level: agent?.level ?? null, source: agent ? 'agent' : 'none', conversationId: null, projectId: null, agentId: query.agentId ?? null, mcpServers: agent?.mcpServers ?? [] };
    }
    const chat = this.preference(partition, 'chat', query.conversationId);
    return { level: chat?.level ?? null, source: chat ? 'chat' : 'none', conversationId: query.conversationId, projectId: null, agentId: null, mcpServers: chat?.mcpServers ?? [] };
  }

  async savePreference(partition: Partition, input: { scope: CodingScope; id: string; level: string; mcpServers?: McpServerRef[] }): Promise<SavedPreference> {
    const body = JSON.stringify({ level: input.level, ...(input.mcpServers && { mcpServers: input.mcpServers }) });
    const reply = await this.request({ method: 'PUT', path: `/api/v1/coding-preferences/${encodeURIComponent(input.scope)}/${encodeURIComponent(input.id)}`, headers: this.headers(partition, true), body, partition, timeoutMs: 10_000 });
    const saved = reply.status === 200 ? (JSON.parse(reply.body.toString('utf8')) as Row) : null;
    if (!saved) throw new Error(`The engine refused the preference (${reply.status}).`);
    await this.load(partition);
    return { scope: input.scope, id: input.id, level: isString(saved.level) ? saved.level : input.level, mcpServers: refsOf(saved.mcpServers), setBy: isString(saved.setBy) ? saved.setBy : partition, setAt: isString(saved.setAt) ? saved.setAt : '' };
  }
}
