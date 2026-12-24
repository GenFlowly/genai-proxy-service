import type { AgentDataStore } from '../agent-data/store';
import type { LogFields } from '../runner/log';
import type { BuildStore, Message, Partition } from '../store/buildStore';
import { ChunkFilters, ChunkIndex, ChunkKind } from './chunks';
import { connectEmbeddingModel } from './embedClient';
import type { EmbedWorkerHandle } from './embedWorkerProtocol';
import { ModelRegistry, ModelRegistryOptions } from './embedding/registry';
import type { EmbeddingModel, InstalledModel } from './embedding/types';
import { fuse, HybridHit, hybridSearch, VectorStore } from './hybrid';
import { indexAgentData } from './indexer';

export type SearchPhase = 'idle' | 'indexing' | 'embedding' | 'paused';

/** Why the indexer stands still: the person asked, a coding job runs, or the Mac is on battery. */
export type PauseReason = 'user' | 'job' | 'battery';

/** How a search was answered: with the model's vectors over the whole filtered set, or by words alone while vectors are still being made. */
export type SearchMode = 'semantic' | 'keyword';

/** The codes the status carries for what went wrong; the apps translate them. */
export const SEARCH_ERROR_CODES = {
  MODEL_LOAD_FAILED: 'SEARCH_MODEL_LOAD_FAILED',
  INDEX_FAILED: 'SEARCH_INDEX_FAILED',
  EMBED_FAILED: 'SEARCH_EMBED_FAILED',
} as const;

export type SearchErrorCode = (typeof SEARCH_ERROR_CODES)[keyof typeof SEARCH_ERROR_CODES];

export interface SearchModelView {
  id: string;
  dims: number;
  sizeBytes: number;
  origin: InstalledModel['origin'];
  active: boolean;
}

export interface SearchStatus {
  phase: SearchPhase;
  pausedBy: PauseReason[];
  chunks: {
    /** Chunks with a vector for the active model. */
    indexed: number;
    total: number;
    byKind: Record<ChunkKind, { indexed: number; total: number }>;
  };
  /** The active model, with whether its worker is up; null when none is installed. */
  model: (SearchModelView & { ready: boolean }) | null;
  models: SearchModelView[];
  /** Where the running pass stands: chunks embedded of those that were missing when it started. */
  progress: { done: number; total: number; ratePerMinute: number | null; etaSeconds: number | null } | null;
  lastIndexedAt: string | null;
  lastError: SearchErrorCode | null;
}

export interface SearchResult {
  hits: HybridHit[];
  mode: SearchMode;
}

export interface SearchServiceDeps {
  /** The chunk index over the agent data folder's index.sqlite; the service does not close it. */
  index: ChunkIndex;
  /** The agent data folder, for the pass over imported turns and notes. */
  agentData: AgentDataStore;
  /** The Build store: its messages are indexed as they are written, and backfilled by the pass. */
  buildStore?: Pick<BuildStore, 'onMessage' | 'messagesForSearch' | 'deadConversations'>;
  /** Where the models are: bundled with the app, downloaded into user data, or built in (tests). */
  models: ModelRegistryOptions;
  /** Starts the embed worker process: utilityProcess.fork of dist/search/embedWorker.js in the app. */
  spawn(): EmbedWorkerHandle;
  log(event: string, fields: LogFields): void;
  now?(): Date;
  /** Texts per forward pass in the embed worker and per call to it; unset, the worker's DEFAULT_BATCH (2) and FILL_BATCH. */
  batchSize?: number;
  /** How long after a Build message is written before its vectors are made; 2 s by default. */
  debounceMs?: number;
  /** How long after start() before the first pass; 5 s by default. */
  startDelayMs?: number;
  device?: 'cpu' | 'coreml';
  loadTimeoutMs?: number;
}

const STATE_KEY = 'indexer.state';
const LAST_INDEXED_KEY = 'indexer.lastIndexedAt';
const MESSAGES_CURSOR_KEY = 'indexer.messagesCursor';
const USER_PAUSED_KEY = 'indexer.userPaused';
const PREVIOUS_MODEL_KEY = 'indexer.previousModel';

/** The workspace a Build message's chunks are filed under: Build has no folder. */
export const BUILD_WORKSPACE = 'build';

const STATUS_THROTTLE_MS = 500;
/** Chunks handed to the worker per call when batchSize is unset; the worker embeds them DEFAULT_BATCH at a time. */
const FILL_BATCH = 32;
const NOTE_CANDIDATES = 200;

type Pass = 'full' | 'embed';

/**
 * Local search for the Mac app (UA-472): one place that owns the chunk index, the model registry,
 * the embed worker and the background indexer, and answers searches for the facade, the Imported
 * conversations page and the context pack.
 *
 * The indexer is incremental (sources already in are skipped by hash), resumable (what has no
 * vector yet is what is left to do; the Build message cursor is kept in the index's settings),
 * cancellable, and paused while a coding job runs, on battery, or when the person asks. A pass
 * runs after start(), after an import, and, debounced, after Build messages are written. The
 * embed worker is spawned on first need and kept while the app runs.
 */
export class SearchService {
  readonly registry: ModelRegistry;
  private vectors: VectorStore | null = null;
  private model: EmbeddingModel | null = null;
  private loading: Promise<EmbeddingModel | null> | null = null;
  private readonly paused = new Set<PauseReason>();
  private phase: SearchPhase = 'idle';
  private progress: SearchStatus['progress'] = null;
  private lastError: SearchErrorCode | null = null;
  private running: Promise<void> | null = null;
  private cancelRequested = false;
  private wanted: Pass | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private debounce: ReturnType<typeof setTimeout> | null = null;
  private readonly listeners: ((status: SearchStatus) => void)[] = [];
  private lastEmitAt = 0;
  private emitTimer: ReturnType<typeof setTimeout> | null = null;
  private stopHooks: (() => void)[] = [];
  private stopped = false;

  constructor(private readonly deps: SearchServiceDeps) {
    this.registry = new ModelRegistry(deps.index, deps.models);
    if (deps.index.setting(USER_PAUSED_KEY) === '1') this.paused.add('user');
    if (this.paused.size) this.phase = 'paused';
  }

  private now(): Date {
    return (this.deps.now ?? (() => new Date()))();
  }

  /**
   * Begins: hooks the Build store so every message written is chunked at once and embedded soon
   * after, and schedules the first pass. A pass a quit cut off is finished by it.
   */
  start(): void {
    const store = this.deps.buildStore;
    if (store) this.stopHooks.push(store.onMessage((partition, message) => this.indexMessage(partition, message)));
    this.schedule('full', this.deps.startDelayMs ?? 5_000);
  }

  /** Ends: the running pass stops, the timers go, the worker is closed. The index stays open for its owner. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const hook of this.stopHooks) hook();
    this.stopHooks = [];
    if (this.timer) clearTimeout(this.timer);
    if (this.debounce) clearTimeout(this.debounce);
    if (this.emitTimer) clearTimeout(this.emitTimer);
    this.timer = this.debounce = this.emitTimer = null;
    this.cancelRequested = true;
    await this.running;
    this.vectors?.close();
    this.vectors = null;
    const model = this.model ?? (await this.loading);
    this.model = null;
    this.loading = null;
    await model?.close().catch(() => undefined);
  }

  // The status

  status(): SearchStatus {
    const active = this.registry.active();
    const installed = this.registry.installed();
    const total = this.deps.index.count();
    const byKindTotal = this.deps.index.countByKind();
    const vectors = active ? this.vectorsFor(active) : null;
    const indexedByKind = vectors ? vectors.countByKind() : { turn: 0, message: 0, note: 0 };
    const view = (model: InstalledModel): SearchModelView => ({ id: model.id, dims: model.dims, sizeBytes: model.sizeBytes, origin: model.origin, active: model.id === active?.id });
    return {
      phase: this.phase,
      pausedBy: [...this.paused].sort(),
      chunks: {
        indexed: indexedByKind.turn + indexedByKind.message + indexedByKind.note,
        total,
        byKind: {
          turn: { indexed: indexedByKind.turn, total: byKindTotal.turn },
          message: { indexed: indexedByKind.message, total: byKindTotal.message },
          note: { indexed: indexedByKind.note, total: byKindTotal.note },
        },
      },
      model: active ? { ...view(active), ready: this.model?.id === active.id } : null,
      models: installed.map(view),
      progress: this.progress,
      lastIndexedAt: this.deps.index.setting(LAST_INDEXED_KEY),
      lastError: this.lastError,
    };
  }

  /** Hears every change of the status; progress during a pass comes at most twice a second. Returns the unsubscribe. */
  onStatus(listener: (status: SearchStatus) => void): () => void {
    this.listeners.push(listener);
    return () => {
      const at = this.listeners.indexOf(listener);
      if (at >= 0) this.listeners.splice(at, 1);
    };
  }

  private emit(throttled = false): void {
    if (!this.listeners.length || this.stopped) return;
    const elapsed = Date.now() - this.lastEmitAt;
    if (throttled && elapsed < STATUS_THROTTLE_MS) {
      if (!this.emitTimer) {
        this.emitTimer = setTimeout(() => {
          this.emitTimer = null;
          this.emit();
        }, STATUS_THROTTLE_MS - elapsed);
        this.emitTimer.unref?.();
      }
      return;
    }
    this.lastEmitAt = Date.now();
    const status = this.status();
    for (const listener of this.listeners) listener(status);
  }

  private setPhase(phase: SearchPhase): void {
    if (this.phase === phase) return;
    this.phase = phase;
    this.emit();
  }

  // Pausing

  /** Holds the indexer: the running pass stops at its next batch and continues on resume. */
  pause(reason: PauseReason = 'user'): void {
    this.paused.add(reason);
    if (reason === 'user') this.deps.index.setSetting(USER_PAUSED_KEY, '1');
    if (this.running) this.wanted = this.wanted ?? 'embed';
    if (!this.running) this.setPhase('paused');
    else this.emit();
    this.deps.log('search indexing paused', { reason });
  }

  resume(reason: PauseReason = 'user'): void {
    if (!this.paused.delete(reason)) return;
    if (reason === 'user') this.deps.index.setSetting(USER_PAUSED_KEY, null);
    this.deps.log('search indexing resumed', { reason, stillPausedBy: [...this.paused].join(',') });
    if (this.paused.size) {
      this.emit();
      return;
    }
    if (!this.running) {
      this.setPhase('idle');
      this.schedule(this.wanted ?? 'embed', 0);
    }
  }

  get isPaused(): boolean {
    return this.paused.size > 0;
  }

  // The passes

  /** Brings the whole index up to date now: imported turns and notes, Build messages, then the vectors. Resolves when the pass ends. */
  indexNow(): Promise<void> {
    this.wanted = 'full';
    return this.runPass();
  }

  /** Resolves once no pass is running; for a quit, and for tests. */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  /** Stops the running pass; nothing is lost, the next pass continues. */
  cancel(): void {
    if (this.running) this.cancelRequested = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.wanted = null;
  }

  private schedule(pass: Pass, delayMs: number): void {
    if (this.stopped) return;
    this.wanted = this.wanted === 'full' ? 'full' : pass;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runPass();
    }, delayMs);
    this.timer.unref?.();
  }

  private runPass(): Promise<void> {
    if (this.running) return this.running;
    if (this.stopped) return Promise.resolve();
    const pass = this.wanted ?? 'embed';
    this.wanted = null;
    this.running = this.pass(pass).finally(() => {
      this.running = null;
      if (this.wanted && !this.paused.size && !this.stopped) this.schedule(this.wanted, 0);
    });
    return this.running;
  }

  private cancelled(): boolean {
    return this.cancelRequested || this.paused.size > 0 || this.stopped;
  }

  private async pass(kind: Pass): Promise<void> {
    if (this.paused.size) {
      this.wanted = kind;
      this.setPhase('paused');
      return;
    }
    this.cancelRequested = false;
    const index = this.deps.index;
    index.setSetting(STATE_KEY, 'running');
    let interrupted = false;
    try {
      if (kind === 'full') {
        this.setPhase('indexing');
        interrupted = await this.indexSources();
      }
      if (!interrupted && !this.cancelled()) interrupted = await this.embedMissing();
      if (!interrupted) {
        index.setSetting(STATE_KEY, 'done');
        index.setSetting(LAST_INDEXED_KEY, this.now().toISOString());
        this.dropPreviousModel();
      }
    } catch (error) {
      this.lastError = SEARCH_ERROR_CODES.INDEX_FAILED;
      this.deps.log('search index failed', { message: (error as Error).message || String(error) });
    } finally {
      this.progress = null;
      if (this.paused.size) {
        this.wanted = this.wanted ?? kind;
        this.setPhase('paused');
      } else this.setPhase('idle');
      if (interrupted && !this.paused.size && !this.cancelRequested) this.wanted = this.wanted ?? kind;
    }
  }

  /** The chunking: imported turns and notes through the indexer, then the Build messages after the cursor. True when cut short. */
  private async indexSources(): Promise<boolean> {
    const result = await indexAgentData(this.deps.agentData, this.deps.index, { cancelled: () => this.cancelled() });
    this.deps.log('search sources indexed', { conversations: result.conversations, turns: result.turns, notes: result.notes, chunks: result.chunks, removed: result.removed, cancelled: result.cancelled });
    if (result.cancelled) return true;
    const store = this.deps.buildStore;
    if (!store) return false;
    let after = this.messagesCursor();
    let indexed = 0;
    for (;;) {
      if (this.cancelled()) return true;
      const batch = store.messagesForSearch(after, 200);
      if (!batch.length) break;
      for (const message of batch) indexed += this.chunkMessage(message.accountId, message).chunks;
      const last = batch[batch.length - 1];
      after = { createdAt: last.createdAt, id: last.id };
      this.deps.index.setSetting(MESSAGES_CURSOR_KEY, JSON.stringify(after));
      await new Promise((resolve) => setImmediate(resolve));
    }
    const dead = store.deadConversations(this.deps.index.messageSources().filter((s): s is { accountId: string; sourceId: string } => s.accountId !== null).map((s) => ({ partition: s.accountId, id: s.sourceId })));
    for (const gone of dead) this.deps.index.removeSource('message', gone.id);
    if (indexed || dead.length) this.deps.log('search build messages indexed', { chunks: indexed, removedConversations: dead.length });
    this.vectors?.invalidate();
    return false;
  }

  private messagesCursor(): { createdAt: string; id: string } | null {
    const raw = this.deps.index.setting(MESSAGES_CURSOR_KEY);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw) as { createdAt?: unknown; id?: unknown };
      return typeof parsed.createdAt === 'string' && typeof parsed.id === 'string' ? { createdAt: parsed.createdAt, id: parsed.id } : null;
    } catch {
      return null;
    }
  }

  private chunkMessage(partition: Partition, message: Message): { chunks: number } {
    return this.deps.index.indexMessage(
      { sourceId: message.conversationId, accountId: partition, workspaceId: BUILD_WORKSPACE, vendor: message.aiVendor ?? 'unbiase', createdAt: message.createdAt },
      { id: message.id, text: message.content, at: message.createdAt },
      this.now().toISOString(),
    );
  }

  /** A Build message as it is written: chunked now, its vectors made a moment later with whatever else is waiting. */
  indexMessage(partition: Partition, message: Message): void {
    if (this.stopped) return;
    try {
      this.chunkMessage(partition, message);
    } catch (error) {
      this.deps.log('search message index failed', { message: (error as Error).message || String(error) });
      return;
    }
    if (this.debounce) clearTimeout(this.debounce);
    this.debounce = setTimeout(() => {
      this.debounce = null;
      this.wanted = this.wanted ?? 'embed';
      void this.runPass();
    }, this.deps.debounceMs ?? 2_000);
    this.debounce.unref?.();
  }

  /** Makes the vectors every chunk lacks for the active model, newest first, a checkpoint per batch. True when cut short. */
  private async embedMissing(): Promise<boolean> {
    const active = this.registry.active();
    if (!active) return false;
    const vectors = this.vectorsFor(active);
    const total = vectors.missingCount();
    if (!total) return false;
    const model = await this.ensureModel();
    if (!model) return false;
    this.setPhase('embedding');
    const started = Date.now();
    this.progress = { done: 0, total, ratePerMinute: null, etaSeconds: null };
    this.emit();
    const yielding: EmbeddingModel = {
      ...model,
      embed: async (texts) => {
        await new Promise((resolve) => setImmediate(resolve));
        return model.embed(texts);
      },
    };
    try {
      const done = await vectors.fill(yielding, {
        batch: this.deps.batchSize ?? FILL_BATCH,
        newestFirst: true,
        cancelled: () => this.cancelled(),
        progress: (count) => {
          const minutes = (Date.now() - started) / 60_000;
          const rate = minutes > 0 ? count / minutes : null;
          this.progress = { done: count, total, ratePerMinute: rate, etaSeconds: rate ? Math.round(((total - count) / rate) * 60) : null };
          this.emit(true);
        },
      });
      this.deps.log('search vectors made', { model: model.id, chunks: done, ms: Date.now() - started });
      return this.cancelled() && done < total;
    } catch (error) {
      this.lastError = SEARCH_ERROR_CODES.EMBED_FAILED;
      this.deps.log('search embed failed', { message: (error as Error).message || String(error) });
      return true;
    }
  }

  // The model

  private vectorsFor(active: InstalledModel): VectorStore {
    if (this.vectors && this.vectors.modelId === active.id) return this.vectors;
    this.vectors?.close();
    this.vectors = new VectorStore(this.deps.index, active.id, active.dims);
    return this.vectors;
  }

  /** The active model's worker, started on first need; null when none is installed or it failed to load (said in the status). */
  private ensureModel(): Promise<EmbeddingModel | null> {
    const active = this.registry.active();
    if (!active) return Promise.resolve(null);
    if (this.model?.id === active.id) return Promise.resolve(this.model);
    if (this.loading) return this.loading;
    const previous = this.model;
    this.model = null;
    this.loading = (async () => {
      await previous?.close().catch(() => undefined);
      try {
        const builtin = this.registry.builtin(active.id);
        const model = builtin ?? await connectEmbeddingModel(active, { spawn: this.deps.spawn, device: this.deps.device, batchSize: this.deps.batchSize, loadTimeoutMs: this.deps.loadTimeoutMs });
        if (this.stopped) {
          await model.close().catch(() => undefined);
          return null;
        }
        this.model = model;
        if (this.lastError === SEARCH_ERROR_CODES.MODEL_LOAD_FAILED) this.lastError = null;
        this.deps.log('search model loaded', { model: model.id, dims: model.dims, origin: active.origin });
        return model;
      } catch (error) {
        this.lastError = SEARCH_ERROR_CODES.MODEL_LOAD_FAILED;
        this.deps.log('search model load failed', { model: active.id, message: (error as Error).message || String(error) });
        return null;
      } finally {
        this.loading = null;
        this.emit();
      }
    })();
    return this.loading;
  }

  /** Whether the active model's worker is up: searches are semantic from here on. */
  get modelReady(): boolean {
    const active = this.registry.active();
    return !!active && this.model?.id === active.id;
  }

  /**
   * Makes an installed model the active one. Its vectors table fills on the next pass; search uses
   * it at once, by words where vectors are still missing. The previous model's table is dropped
   * once the new one is complete.
   */
  setActiveModel(id: string): SearchStatus {
    const previous = this.registry.active();
    const next = this.registry.setActive(id);
    if (previous && previous.id !== next.id) {
      this.deps.index.setSetting(PREVIOUS_MODEL_KEY, previous.id);
      this.deps.log('search model switched', { from: previous.id, to: next.id });
      const model = this.model;
      this.model = null;
      void model?.close().catch(() => undefined);
      this.schedule('embed', 0);
    }
    this.emit();
    return this.status();
  }

  private dropPreviousModel(): void {
    const previous = this.deps.index.setting(PREVIOUS_MODEL_KEY);
    const active = this.registry.active();
    if (!previous || !active || previous === active.id) return;
    const installed = this.registry.find(previous);
    const old = new VectorStore(this.deps.index, previous, installed?.dims ?? active.dims);
    old.drop();
    this.deps.index.setSetting(PREVIOUS_MODEL_KEY, null);
    this.deps.log('search model table dropped', { model: previous });
  }

  // Searching

  /**
   * Keyword and vector hits fused, within the filters. Semantic when the model is up and every
   * chunk of the filtered set has its vector; by words alone while vectors are still being made,
   * with whatever vectors already exist joining in.
   */
  async search(query: string, filters: ChunkFilters = {}, limit = 20): Promise<SearchResult> {
    const text = query.trim();
    if (!text) return { hits: [], mode: 'keyword' };
    const active = this.registry.active();
    const model = active ? await this.ensureModel() : null;
    if (!model || !active) return { hits: fuse(this.deps.index, this.deps.index.keywordSearch(text, filters, limit), [], limit), mode: 'keyword' };
    const vectors = this.vectorsFor(active);
    const hits = await hybridSearch(this.deps.index, vectors, model, text, filters, limit);
    return { hits, mode: vectors.missingCount(filters) === 0 ? 'semantic' : 'keyword' };
  }

  /**
   * The notes most relevant to a prompt, for the context pack: the note ids (their paths within
   * the agent data folder) of the given workspaces, best first; a note with no hit is left out.
   */
  async rankNotes(prompt: string, workspaceIds: string[]): Promise<string[]> {
    const wanted = new Set(workspaceIds);
    const { hits } = await this.search(prompt, { kind: 'note', accountId: null }, NOTE_CANDIDATES);
    const seen: string[] = [];
    for (const hit of hits) if (wanted.has(hit.chunk.workspaceId) && !seen.includes(hit.chunk.sourceId)) seen.push(hit.chunk.sourceId);
    return seen;
  }
}
