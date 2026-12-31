import { type HostIdentity, LOCAL_PARTITION, partitionOf } from '../facade/types';
import type { InstalledModel } from '../models/types';
import type { LogFields } from '../runner/log';
import type { EngineReply, EngineRequest } from './unixHttp';

/** What the indexer is doing (I-9 rule 31): the sidecar indexes, this side only asks and tells. */
export type SearchPhase = 'idle' | 'indexing' | 'embedding' | 'paused';

/** Why the indexer stands still: the person asked, a coding job runs, or the Mac is on battery. */
export type PauseReason = 'user' | 'job' | 'battery';

/** Whether a search goes by meaning too: `rebuilding` while a changed model embeds everything anew, `paused_offline` while a vendor's model can't be reached. */
export type SemanticState = 'ready' | 'rebuilding' | 'paused_offline';

/** The account's "Use my embedding key on this Mac": the switch, and whether this Mac holds a key it could use. */
export interface EmbeddingSetting {
  useAccountKey: boolean;
  hasKey: boolean;
}

/** How a search was answered: with vectors, or by words alone while there are none yet. */
export type SearchMode = 'semantic' | 'keyword';

/** The kinds of the agent-data folder the sidecar indexes for this side. */
export type AgentDataKind = 'turn' | 'note';

export interface SearchModelView {
  id: string;
  dims: number;
  sizeBytes: number;
  origin: InstalledModel['origin'];
  active: boolean;
}

/** The Settings › Mac app › Search page's view of the index (onSearchStatus), the shape it had before the sidecar. */
export interface SearchStatus {
  phase: SearchPhase;
  pausedBy: PauseReason[];
  chunks: {
    indexed: number;
    total: number;
    byKind: Record<'turn' | 'message' | 'note', { indexed: number; total: number }>;
  };
  model: (SearchModelView & { ready: boolean }) | null;
  models: SearchModelView[];
  progress: { done: number; total: number; ratePerMinute: number | null; etaSeconds: number | null } | null;
  lastIndexedAt: string | null;
  lastError: string | null;
  semantic: SemanticState;
}

/** A turn or a note of the agent-data folder, as the sidecar indexes it. `rev` says whether it changed since. */
export interface AgentDataDocument {
  rev: string;
  text: string;
  workspaceId: string;
  vendor: string;
  createdAt: string | null;
  title?: string | null;
  /** A turn's conversation and seq. */
  conversationId?: string;
  seq?: number;
  /** A note's path within the agent-data folder. */
  path?: string;
}

/** One hit of the agent-data folder: a chunk of a turn (sourceId the conversation, sourceRef the seq) or of a note (sourceId its path). */
export interface AgentDataHit {
  kind: AgentDataKind;
  sourceId: string;
  sourceRef: string;
  workspaceId: string;
  vendor: string;
  createdAt: string | null;
  text: string;
  chunk: number;
  score: number;
  keywordRank: number | null;
  vectorRank: number | null;
}

export interface AgentDataResult {
  hits: AgentDataHit[];
  mode: SearchMode;
}

export interface AgentDataQuery {
  kinds?: AgentDataKind[];
  /** The workspace records to search in; all of them when left out. */
  workspaceIds?: string[];
  limit: number;
}

/** What the client needs of the supervisor: a signed request to the sidecar. */
export interface EngineCaller {
  request(request: EngineRequest): Promise<EngineReply>;
}

export interface EngineSearchOptions {
  engine(): EngineCaller | null;
  /** The embedding models on this Mac, for the page's list. */
  models(): InstalledModel[];
  log(event: string, fields?: LogFields): void;
  /** How often the status is read while someone listens; 2 s by default. */
  pollMs?: number;
}

export class EngineSearchUnavailable extends Error {
  constructor(readonly status: number | null) {
    super(status === null ? 'The engine is not running.' : `The engine answered ${status}.`);
    this.name = 'EngineSearchUnavailable';
  }
}

/** The model the sidecar embeds with until the person chooses another one: granite, bundled with the app. */
export const ENGINE_EMBEDDING_MODEL = 'granite-embedding-small-english-r2';
const EMPTY_KIND = { indexed: 0, total: 0 };

interface SidecarStatus {
  phase: SearchPhase;
  pausedBy: PauseReason[];
  chunks: { indexed: number; total: number; byKind: Record<string, { indexed: number; total: number }> };
  model: { id: string; dims: number | null; ready: boolean } | null;
  progress: { done: number; total: number; ratePerMinute: number | null; etaSeconds: number | null } | null;
  lastIndexedAt: string | null;
  lastError: string | null;
  semantic?: SemanticState;
  /** What `setOffline` last told it. */
  offline?: boolean;
}

/** One number of the engine's search metrics, as `/engine/search/status` lists them. */
export interface SearchCounter {
  name: string;
  labels: Record<string, string>;
  value: number;
}

/** The engine's search counters since it started; null when it doesn't answer or an earlier engine has none. */
export async function searchCounters(engine: EngineCaller): Promise<readonly SearchCounter[] | null> {
  try {
    const reply = await engine.request({ method: 'GET', path: '/engine/search/status', timeoutMs: 5_000 });
    if (reply.status !== 200) return null;
    const { counters } = JSON.parse(reply.body.toString('utf8')) as { counters?: unknown };
    return Array.isArray(counters) ? (counters as SearchCounter[]) : null;
  } catch {
    return null;
  }
}

/**
 * Search through the engine sidecar (UA-620): the sidecar holds the one index and makes the
 * vectors; this side feeds it the agent-data folder, tells it when to stand still (on battery,
 * during a coding job, when the person pauses it) and asks it for the recall tools, the context
 * pack and the Imported page. The pause reasons and whether the Mac is offline live here and are
 * sent again whenever the sidecar's differ, so a restarted sidecar keeps them.
 */
export class EngineSearch {
  private readonly paused = new Set<PauseReason>();
  private offline = false;
  private readonly listeners: ((status: SearchStatus) => void)[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private last = '';
  private lastStatus: SearchStatus | null = null;

  constructor(private readonly options: EngineSearchOptions) {}

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const engine = this.options.engine();
    if (!engine) throw new EngineSearchUnavailable(null);
    let reply: EngineReply;
    try {
      reply = await engine.request({
        method,
        path,
        ...(body !== undefined && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }),
        timeoutMs: 60_000,
      });
    } catch {
      throw new EngineSearchUnavailable(null);
    }
    if (reply.status !== 200) throw new EngineSearchUnavailable(reply.status);
    return JSON.parse(reply.body.toString('utf8')) as T;
  }

  // The agent-data folder

  async revs(kind: AgentDataKind): Promise<Map<string, string>> {
    const { revs } = await this.call<{ revs: Record<string, string | null> }>('GET', `/engine/search/revs?kind=${kind}`);
    const out = new Map<string, string>();
    for (const [id, rev] of Object.entries(revs)) if (typeof rev === 'string') out.set(id.slice(kind.length + 1), rev);
    return out;
  }

  async documents(kind: AgentDataKind, documents: AgentDataDocument[]): Promise<{ changed: number; skipped: number; refused: number }> {
    return this.call('POST', '/engine/search/documents', { kind, documents });
  }

  /** Every document of a kind still in the folder, by id (`<conversation>:<seq>` or the note's path); the others go. */
  async keep(kind: AgentDataKind, ids: string[]): Promise<number> {
    return (await this.call<{ removed: number }>('POST', '/engine/search/keep', { kind, ids })).removed;
  }

  async query(query: string, options: AgentDataQuery): Promise<AgentDataResult> {
    return this.call('POST', '/engine/search/query', { q: query, kinds: options.kinds, workspaceIds: options.workspaceIds, limit: options.limit });
  }

  /** The notes of these workspace records that match a prompt, best first, by path: the context pack's ranking. */
  async rankNotes(prompt: string, workspaceIds: string[]): Promise<string[]> {
    const { hits } = await this.query(prompt, { kinds: ['note'], workspaceIds, limit: 200 });
    const seen: string[] = [];
    for (const hit of hits) if (!seen.includes(hit.sourceId)) seen.push(hit.sourceId);
    return seen;
  }

  // Standing still

  pause(reason: PauseReason = 'user'): void {
    if (this.paused.has(reason)) return;
    this.paused.add(reason);
    this.options.log('search indexing paused', { reason });
    void this.sendPause();
  }

  resume(reason: PauseReason = 'user'): void {
    if (!this.paused.delete(reason)) return;
    this.options.log('search indexing resumed', { reason, stillPausedBy: [...this.paused].join(',') });
    void this.sendPause();
  }

  /** Without the internet a vendor's model can't embed: only the partitions that use one stand still. */
  setOffline(offline: boolean): void {
    if (offline === this.offline) return;
    this.offline = offline;
    void this.sendPause();
  }

  get pausedBy(): PauseReason[] {
    return [...this.paused].sort();
  }

  private async sendPause(): Promise<void> {
    try {
      this.accept(await this.call<SidecarStatus>('POST', '/engine/search/pause', { reasons: this.pausedBy, offline: this.offline }));
    } catch {
      // The next status read sends them again.
    }
  }

  /** Has the sidecar check every row of the store against the index now. */
  async indexNow(): Promise<void> {
    await this.call('POST', '/engine/search/reindex');
  }

  /** The sidecar embeds everything anew in the background and searches the old vectors until that is done. */
  async setActiveModel(id: string): Promise<SearchStatus> {
    if (!this.options.models().some((model) => model.id === id)) throw new Error(`No embedding model "${id}" is installed.`);
    return this.accept(await this.call<SidecarStatus>('PUT', '/engine/search/model', { id }));
  }

  /** The model in use, or the default until the sidecar has said. */
  get activeModel(): string {
    return this.lastStatus?.model?.id ?? ENGINE_EMBEDDING_MODEL;
  }

  async embeddingSetting(account: string): Promise<EmbeddingSetting> {
    return this.call('GET', `/engine/partitions/${encodeURIComponent(account)}/embedding`);
  }

  async setEmbeddingSetting(account: string, useAccountKey: boolean): Promise<EmbeddingSetting> {
    return this.call('PUT', `/engine/partitions/${encodeURIComponent(account)}/embedding`, { useAccountKey });
  }

  // The status

  async status(): Promise<SearchStatus> {
    try {
      const raw = await this.call<SidecarStatus>('GET', '/engine/search/status');
      const toldOffline = raw.offline === undefined || raw.offline === this.offline;
      if ([...raw.pausedBy].sort().join(',') !== this.pausedBy.join(',') || !toldOffline) void this.sendPause();
      return this.accept(raw);
    } catch {
      return this.lastStatus ?? this.view(null);
    }
  }

  private accept(raw: SidecarStatus): SearchStatus {
    const status = this.view(raw);
    this.lastStatus = status;
    const text = JSON.stringify(status);
    if (text !== this.last) {
      this.last = text;
      for (const listener of this.listeners) listener(status);
    }
    return status;
  }

  private view(raw: SidecarStatus | null): SearchStatus {
    const installed = this.options.models();
    const activeId = raw?.model?.id ?? ENGINE_EMBEDDING_MODEL;
    const models = installed.map((m) => ({ id: m.id, dims: m.dims, sizeBytes: m.sizeBytes, origin: m.origin, active: m.id === activeId }));
    const active = models.find((m) => m.active);
    const kind = (name: string) => raw?.chunks.byKind[name] ?? EMPTY_KIND;
    const message = ['message', 'instruction', 'part', 'memory'].reduce((sum, name) => ({ indexed: sum.indexed + kind(name).indexed, total: sum.total + kind(name).total }), { indexed: 0, total: 0 });
    return {
      phase: raw?.phase ?? (this.paused.size ? 'paused' : 'idle'),
      pausedBy: this.pausedBy,
      chunks: { indexed: raw?.chunks.indexed ?? 0, total: raw?.chunks.total ?? 0, byKind: { turn: kind('turn'), message, note: kind('note') } },
      model: active ? { ...active, ready: !!raw?.model?.ready } : null,
      models,
      progress: raw?.progress ?? null,
      lastIndexedAt: raw?.lastIndexedAt ?? null,
      lastError: raw?.lastError ?? null,
      semantic: raw?.semantic ?? 'ready',
    };
  }

  /** Hears every change of the status, read every couple of seconds while the app runs. Returns the unsubscribe. */
  onStatus(listener: (status: SearchStatus) => void): () => void {
    this.listeners.push(listener);
    return () => {
      const at = this.listeners.indexOf(listener);
      if (at >= 0) this.listeners.splice(at, 1);
    };
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.status(), this.options.pollMs ?? 2_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

/** The switch of the account signed in now, by the app's own session: a page never says whose it is, and This Mac has none. */
export function accountEmbedding(identity: () => HostIdentity, search: Pick<EngineSearch, 'embeddingSetting' | 'setEmbeddingSetting'>) {
  const account = (): string | null => {
    const partition = partitionOf(identity());
    return partition === LOCAL_PARTITION ? null : partition;
  };
  return {
    embeddingSetting: async (): Promise<EmbeddingSetting | null> => {
      const id = account();
      return id ? search.embeddingSetting(id) : null;
    },
    setEmbeddingSetting: async (useAccountKey: boolean): Promise<EmbeddingSetting> => {
      const id = account();
      if (!id) throw new Error('Not signed in.');
      return search.setEmbeddingSetting(id, useAccountKey);
    },
  };
}
