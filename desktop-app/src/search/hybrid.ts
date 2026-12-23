import type { DatabaseSync } from 'node:sqlite';
import { Chunk, ChunkFilters, ChunkIndex, ChunkKind, ChunkSource, filterClauses, KeywordHit } from './chunks';
import { blobToVector, EmbeddingModel, halfBlobToVector, vectorToHalfBlob } from './embedding/types';

export interface VectorHit {
  chunkId: number;
  /** Cosine similarity, the vectors being unit length. */
  score: number;
}

export interface HybridHit {
  chunkId: number;
  /** The reciprocal rank fusion score. */
  score: number;
  keywordRank: number | null;
  vectorRank: number | null;
  chunk: Chunk;
  snippet: string | null;
}

export interface HybridOptions {
  /** How many hits each side contributes before fusion. */
  candidates?: number;
  /** The fusion constant: 60 is the usual. */
  k?: number;
}

export interface MissingOptions {
  filters?: ChunkFilters;
  /** Newest chunks first, so recent conversations are searchable soonest; else by id. */
  newestFirst?: boolean;
}

export const RRF_K = 60;
export const CANDIDATES = 50;

/** The vectors table of a model: its id with anything but letters, digits and underscores as underscores. */
export function vectorsTable(modelId: string): string {
  return `vectors_${modelId.replace(/[^A-Za-z0-9_]/g, '_')}`;
}

/** The ranks of two hit lists fused: each item scores the sum of 1 / (k + rank) over the lists that hold it. */
export function reciprocalRankFusion(lists: number[][], k = RRF_K): { id: number; score: number; ranks: (number | null)[] }[] {
  const scores = new Map<number, { score: number; ranks: (number | null)[] }>();
  lists.forEach((list, which) => {
    list.forEach((id, index) => {
      const entry = scores.get(id) ?? { score: 0, ranks: lists.map(() => null) };
      entry.score += 1 / (k + index + 1);
      entry.ranks[which] = index + 1;
      scores.set(id, entry);
    });
  });
  return [...scores.entries()].map(([id, entry]) => ({ id, ...entry })).sort((a, b) => b.score - a.score || a.id - b.id);
}

/**
 * One account's vectors in memory: rows of the matrix, the chunk id of each, the filter columns
 * of each (workspace and vendor interned to numbers, the kind, the creation instant), and the
 * rows deleted since the load.
 */
interface Loaded {
  ids: Int32Array;
  matrix: Float32Array;
  workspace: Int32Array;
  vendor: Int32Array;
  kind: Uint8Array;
  /** Milliseconds since the epoch; NaN when the chunk has no time. */
  created: Float64Array;
  rows: number;
  /** Chunk id to row. */
  at: Map<number, number>;
  tombstones: Set<number>;
}

/** What a vector's row needs to know about its chunk, to be filtered in memory. */
export type ChunkMeta = Pick<ChunkSource, 'accountId' | 'workspaceId' | 'vendor' | 'kind' | 'createdAt'>;

const KIND_CODES: Record<ChunkKind, number> = { turn: 1, message: 2, note: 3 };

/** A filter as a test of one row's columns; null when every row passes. */
interface RowTest {
  workspace: number | null;
  vendor: number | null;
  kind: number | null;
  from: number | null;
  to: number | null;
}

/** The top k of a stream of scored ids, kept sorted best first; ties go to the lower id. */
class TopK {
  readonly ids: number[] = [];
  readonly scores: number[] = [];

  constructor(private readonly k: number) {}

  offer(id: number, score: number): void {
    const n = this.scores.length;
    if (n >= this.k) {
      const worst = this.scores[n - 1];
      if (score < worst || (score === worst && id > this.ids[n - 1])) return;
    }
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.scores[mid] > score || (this.scores[mid] === score && this.ids[mid] < id)) lo = mid + 1;
      else hi = mid;
    }
    this.ids.splice(lo, 0, id);
    this.scores.splice(lo, 0, score);
    if (this.ids.length > this.k) {
      this.ids.pop();
      this.scores.pop();
    }
  }

  hits(): VectorHit[] {
    return this.ids.map((chunkId, i) => ({ chunkId, score: this.scores[i] }));
  }
}

/**
 * One model's vectors over the chunk index: a binary16 blob per chunk in a table named after the
 * model, and, for searching, every vector of an account in memory as one matrix, scored by
 * brute-force cosine against the query within the filters. The matrix is loaded on the first
 * search and kept current: a vector put while it is loaded is appended, a chunk the index deletes
 * is marked gone, and anything written by another process is seen on the next `invalidate`.
 * 150,000 vectors of 384 dimensions scan in tens of milliseconds; a vector index comes when a
 * Mac holds more than this is good for.
 */
export class VectorStore {
  private readonly table: string;
  private readonly db: DatabaseSync;
  private readonly cache = new Map<string, Loaded>();
  private readonly stopListening: () => void;
  /** Workspace ids and vendors as small numbers, for the filter columns. */
  private readonly codes = new Map<string, number>();

  constructor(private readonly index: ChunkIndex, readonly modelId: string, readonly dims: number) {
    this.table = vectorsTable(modelId);
    this.db = index.db;
    this.db.exec(`create table if not exists ${this.table} (chunk_id integer primary key references chunks(id) on delete cascade, vector blob not null)`);
    this.stopListening = index.onRemove((ids) => {
      for (const loaded of this.cache.values()) for (const id of ids) if (loaded.at.has(id)) loaded.tombstones.add(id);
    });
  }

  /** Stops following the index; the table stays. */
  close(): void {
    this.stopListening();
    this.cache.clear();
  }

  /** Deletes the table and everything in memory: for a model that is no longer wanted. */
  drop(): void {
    this.close();
    this.db.exec(`drop table if exists ${this.table}`);
  }

  /** Forgets what is in memory; the next search reads the table again. For writes made by another process. */
  invalidate(): void {
    this.cache.clear();
  }

  /** Chunks with no vector yet, within the filters: by id, or newest first. */
  missing(limit = 256, options: MissingOptions | ChunkFilters = {}): Chunk[] {
    const { filters, newestFirst } = 'filters' in options || 'newestFirst' in options ? (options as MissingOptions) : { filters: options as ChunkFilters, newestFirst: false };
    const { where, params } = filterClauses(filters ?? {});
    const clause = where.length ? ` and ${where.join(' and ')}` : '';
    const order = newestFirst ? 'c.created_at desc, c.id desc' : 'c.id';
    return this.index.chunks(this.db.prepare(`select c.id from chunks c left join ${this.table} v on v.chunk_id = c.id where v.chunk_id is null${clause} order by ${order} limit ?`).all(...params, limit).map((row) => Number(row.id)));
  }

  /** How many chunks lack a vector, within the filters. */
  missingCount(filters: ChunkFilters = {}): number {
    const { where, params } = filterClauses(filters);
    const clause = where.length ? ` and ${where.join(' and ')}` : '';
    return Number(this.db.prepare(`select count(*) as n from chunks c left join ${this.table} v on v.chunk_id = c.id where v.chunk_id is null${clause}`).get(...params)?.n ?? 0);
  }

  /**
   * Stores a chunk's vector. With the chunk's fields given, a loaded matrix of its account takes
   * the row at once; without them, what is in memory is forgotten and read again on the next search.
   */
  put(chunkId: number, vector: Float32Array, meta?: ChunkMeta): void {
    if (vector.length !== this.dims) throw new Error(`A ${vector.length}-dimensional vector for a ${this.dims}-dimensional model.`);
    this.db.prepare(`insert into ${this.table} (chunk_id, vector) values (?, ?) on conflict(chunk_id) do update set vector = excluded.vector`).run(chunkId, vectorToHalfBlob(vector));
    if (!meta) {
      this.cache.clear();
      return;
    }
    for (const key of [cacheKey(undefined), cacheKey(meta.accountId)]) {
      const loaded = this.cache.get(key);
      if (loaded) this.append(loaded, chunkId, vector, meta);
    }
  }

  putAll(entries: { chunkId: number; vector: Float32Array; meta?: ChunkMeta }[]): void {
    this.db.exec('begin immediate');
    try {
      for (const entry of entries) this.put(entry.chunkId, entry.vector, entry.meta);
      this.db.exec('commit');
    } catch (error) {
      this.db.exec('rollback');
      throw error;
    }
  }

  count(): number {
    return Number(this.db.prepare(`select count(*) as n from ${this.table}`).get()?.n ?? 0);
  }

  /** How many chunks of each kind have a vector. */
  countByKind(): Record<ChunkKind, number> {
    const out: Record<ChunkKind, number> = { turn: 0, message: 0, note: 0 };
    for (const row of this.db.prepare(`select c.kind, count(*) as n from ${this.table} v join chunks c on c.id = v.chunk_id group by c.kind`).all()) out[String(row.kind) as ChunkKind] = Number(row.n);
    return out;
  }

  /** Embeds and stores every chunk without a vector, in batches, until none is left or the caller stops it. */
  async fill(model: EmbeddingModel, options: { batch?: number; filters?: ChunkFilters; newestFirst?: boolean; cancelled?(): boolean; progress?(done: number): void } = {}): Promise<number> {
    let done = 0;
    for (;;) {
      if (options.cancelled?.()) return done;
      const chunks = this.missing(options.batch ?? 64, { filters: options.filters, newestFirst: options.newestFirst });
      if (!chunks.length) return done;
      const vectors = await model.embed(chunks.map((c) => `${model.documentPrefix}${c.text}`));
      if (options.cancelled?.()) return done;
      this.putAll(chunks.map((c, i) => ({ chunkId: c.id, vector: vectors[i], meta: c })));
      done += chunks.length;
      options.progress?.(done);
    }
  }

  /** The rows in memory for an account, and how many are marked gone: what the status page shows as memory. */
  loadedRows(): { rows: number; bytes: number } {
    let rows = 0;
    for (const loaded of this.cache.values()) rows += loaded.rows;
    return { rows, bytes: rows * this.dims * 4 };
  }

  private code(value: string): number {
    let code = this.codes.get(value);
    if (code === undefined) {
      code = this.codes.size + 1;
      this.codes.set(value, code);
    }
    return code;
  }

  private setColumns(loaded: Loaded, row: number, chunkId: number, meta: ChunkMeta): void {
    loaded.ids[row] = chunkId;
    loaded.workspace[row] = this.code(meta.workspaceId);
    loaded.vendor[row] = this.code(meta.vendor);
    loaded.kind[row] = KIND_CODES[meta.kind] ?? 0;
    loaded.created[row] = meta.createdAt ? Date.parse(meta.createdAt) : NaN;
  }

  private append(loaded: Loaded, chunkId: number, vector: Float32Array, meta: ChunkMeta): void {
    const existing = loaded.at.get(chunkId);
    if (existing !== undefined) {
      loaded.matrix.set(vector, existing * this.dims);
      this.setColumns(loaded, existing, chunkId, meta);
      loaded.tombstones.delete(chunkId);
      return;
    }
    if (loaded.rows * this.dims === loaded.matrix.length) {
      const capacity = Math.max(64, Math.ceil(loaded.rows * 1.5));
      const grow = <T extends Int32Array | Uint8Array | Float64Array>(old: T, make: (n: number) => T): T => {
        const next = make(capacity);
        next.set(old as never);
        return next;
      };
      const matrix = new Float32Array(capacity * this.dims);
      matrix.set(loaded.matrix);
      loaded.matrix = matrix;
      loaded.ids = grow(loaded.ids, (n) => new Int32Array(n));
      loaded.workspace = grow(loaded.workspace, (n) => new Int32Array(n));
      loaded.vendor = grow(loaded.vendor, (n) => new Int32Array(n));
      loaded.kind = grow(loaded.kind, (n) => new Uint8Array(n));
      loaded.created = grow(loaded.created, (n) => new Float64Array(n));
    }
    loaded.matrix.set(vector, loaded.rows * this.dims);
    this.setColumns(loaded, loaded.rows, chunkId, meta);
    loaded.at.set(chunkId, loaded.rows);
    loaded.rows++;
  }

  private load(accountId: string | null | undefined): Loaded {
    const key = cacheKey(accountId);
    const cached = this.cache.get(key);
    if (cached) {
      if (cached.tombstones.size > 0 && cached.tombstones.size * 10 > cached.rows) this.cache.delete(key);
      else return cached;
    }
    const { where, params } = filterClauses({ accountId });
    const rows = this.db.prepare(`select v.chunk_id as id, v.vector as vector, c.account_id, c.workspace_id, c.vendor, c.kind, c.created_at from ${this.table} v join chunks c on c.id = v.chunk_id${where.length ? ` where ${where.join(' and ')}` : ''} order by v.chunk_id`).all(...params);
    const n = rows.length;
    const loaded: Loaded = {
      ids: new Int32Array(n), matrix: new Float32Array(n * this.dims), workspace: new Int32Array(n), vendor: new Int32Array(n), kind: new Uint8Array(n), created: new Float64Array(n),
      rows: n, at: new Map<number, number>(), tombstones: new Set(),
    };
    rows.forEach((row, i) => {
      const id = Number(row.id);
      loaded.at.set(id, i);
      this.setColumns(loaded, i, id, {
        accountId: row.account_id === null ? null : String(row.account_id), workspaceId: String(row.workspace_id), vendor: String(row.vendor), kind: String(row.kind) as ChunkKind, createdAt: row.created_at === null ? null : String(row.created_at),
      });
      const blob = row.vector as Uint8Array;
      if (blob.byteLength === this.dims * 2) halfBlobToVector(blob, loaded.matrix, i * this.dims);
      else loaded.matrix.set(blobToVector(blob), i * this.dims);
    });
    this.cache.set(key, loaded);
    return loaded;
  }

  /** The filters beyond the account as a test of the columns; null when there is none. A value never seen fails every row. */
  private rowTest(filters: ChunkFilters): RowTest | null {
    const code = (value: string | undefined) => (value === undefined ? null : (this.codes.get(value) ?? -1));
    const test: RowTest = {
      workspace: code(filters.workspaceId),
      vendor: code(filters.vendor),
      kind: filters.kind === undefined ? null : (KIND_CODES[filters.kind] ?? -1),
      from: filters.from ? Date.parse(filters.from) : null,
      to: filters.to ? Date.parse(filters.to) : null,
    };
    return test.workspace === null && test.vendor === null && test.kind === null && test.from === null && test.to === null ? null : test;
  }

  /** The nearest chunks to a query vector, by cosine, within the filters. */
  search(query: Float32Array, filters: ChunkFilters = {}, limit = CANDIDATES): VectorHit[] {
    const loaded = this.load(filters.accountId);
    const top = new TopK(Math.max(1, limit));
    const test = this.rowTest(filters);
    const gone = loaded.tombstones.size > 0;
    for (let row = 0; row < loaded.rows; row++) {
      if (test) {
        if (test.kind !== null && loaded.kind[row] !== test.kind) continue;
        if (test.vendor !== null && loaded.vendor[row] !== test.vendor) continue;
        if (test.workspace !== null && loaded.workspace[row] !== test.workspace) continue;
        if (test.from !== null && !(loaded.created[row] >= test.from)) continue;
        if (test.to !== null && !(loaded.created[row] <= test.to)) continue;
      }
      const id = loaded.ids[row];
      if (gone && loaded.tombstones.has(id)) continue;
      top.offer(id, this.score(query, loaded.matrix, row));
    }
    return top.hits();
  }

  /** The dot product of the query and one row, four lanes at a time, with no view allocated per row. */
  private score(query: Float32Array, matrix: Float32Array, row: number): number {
    const dims = this.dims;
    const base = row * dims;
    let a = 0;
    let b = 0;
    let c = 0;
    let d = 0;
    let i = 0;
    const end = dims - 3;
    for (; i < end; i += 4) {
      a += query[i] * matrix[base + i];
      b += query[i + 1] * matrix[base + i + 1];
      c += query[i + 2] * matrix[base + i + 2];
      d += query[i + 3] * matrix[base + i + 3];
    }
    for (; i < dims; i++) a += query[i] * matrix[base + i];
    return a + b + c + d;
  }

}

function cacheKey(accountId: string | null | undefined): string {
  return accountId === undefined ? '*' : accountId === null ? '' : `=${accountId}`;
}

/**
 * Keyword and vector hits fused by reciprocal rank: the top candidates of each, scored 1 / (k + rank)
 * and summed, so a chunk both find comes first and one only the words find still shows.
 */
export async function hybridSearch(index: ChunkIndex, vectors: VectorStore, model: EmbeddingModel, query: string, filters: ChunkFilters = {}, limit = 20, options: HybridOptions = {}): Promise<HybridHit[]> {
  const candidates = options.candidates ?? CANDIDATES;
  const keyword = index.keywordSearch(query, filters, candidates);
  const [queryVector] = await model.embed([`${model.queryPrefix}${query}`]);
  const vector = vectors.search(queryVector, filters, candidates);
  return fuse(index, keyword, vector, limit, options.k);
}

/** The fusion itself, for callers that already have both lists. */
export function fuse(index: ChunkIndex, keyword: KeywordHit[], vector: VectorHit[], limit: number, k = RRF_K): HybridHit[] {
  const fused = reciprocalRankFusion([keyword.map((h) => h.chunkId), vector.map((h) => h.chunkId)], k).slice(0, Math.max(1, limit));
  const chunks = new Map(index.chunks(fused.map((f) => f.id)).map((c) => [c.id, c]));
  const snippets = new Map(keyword.map((h) => [h.chunkId, h.snippet]));
  return fused.flatMap((entry) => {
    const chunk = chunks.get(entry.id);
    if (!chunk) return [];
    return [{ chunkId: entry.id, score: entry.score, keywordRank: entry.ranks[0], vectorRank: entry.ranks[1], chunk, snippet: snippets.get(entry.id) ?? null }];
  });
}
