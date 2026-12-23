import type { DatabaseSync } from 'node:sqlite';
import { Chunk, ChunkFilters, ChunkIndex, filterClauses, KeywordHit } from './chunks';
import { blobToVector, dot, EmbeddingModel, vectorToBlob } from './embedding/types';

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

interface Loaded {
  ids: Int32Array;
  matrix: Float32Array;
  dims: number;
  version: number;
}

/**
 * One model's vectors over the chunk index: a blob per chunk in a table named after the model,
 * and, for searching, every vector in memory as one matrix per account, scored by brute-force
 * cosine against the query with the filters applied first. Thousands of chunks search in a few
 * milliseconds; a vector index comes when a Mac holds more than this is good for.
 */
export class VectorStore {
  private readonly table: string;
  private readonly db: DatabaseSync;
  private readonly cache = new Map<string, Loaded>();
  private puts = 0;

  constructor(private readonly index: ChunkIndex, readonly modelId: string, readonly dims: number) {
    this.table = vectorsTable(modelId);
    this.db = index.db;
    this.db.exec(`create table if not exists ${this.table} (chunk_id integer primary key references chunks(id) on delete cascade, vector blob not null)`);
  }

  /** Chunk ids with no vector yet, oldest first, within the filters. */
  missing(limit = 256, filters: ChunkFilters = {}): Chunk[] {
    const { where, params } = filterClauses(filters);
    const clause = where.length ? ` and ${where.join(' and ')}` : '';
    return this.index.chunks(this.db.prepare(`select c.id from chunks c left join ${this.table} v on v.chunk_id = c.id where v.chunk_id is null${clause} order by c.id limit ?`).all(...params, limit).map((row) => Number(row.id)));
  }

  put(chunkId: number, vector: Float32Array): void {
    if (vector.length !== this.dims) throw new Error(`A ${vector.length}-dimensional vector for a ${this.dims}-dimensional model.`);
    this.db.prepare(`insert into ${this.table} (chunk_id, vector) values (?, ?) on conflict(chunk_id) do update set vector = excluded.vector`).run(chunkId, vectorToBlob(vector));
    this.puts++;
  }

  putAll(entries: { chunkId: number; vector: Float32Array }[]): void {
    this.db.exec('begin immediate');
    try {
      for (const entry of entries) this.put(entry.chunkId, entry.vector);
      this.db.exec('commit');
    } catch (error) {
      this.db.exec('rollback');
      throw error;
    }
  }

  count(): number {
    return Number(this.db.prepare(`select count(*) as n from ${this.table}`).get()?.n ?? 0);
  }

  /** Embeds and stores every chunk without a vector, in batches, until none is left or the caller stops it. */
  async fill(model: EmbeddingModel, options: { batch?: number; filters?: ChunkFilters; cancelled?(): boolean; progress?(done: number): void } = {}): Promise<number> {
    let done = 0;
    for (;;) {
      if (options.cancelled?.()) return done;
      const chunks = this.missing(options.batch ?? 64, options.filters);
      if (!chunks.length) return done;
      const vectors = await model.embed(chunks.map((c) => `${model.documentPrefix}${c.text}`));
      this.putAll(chunks.map((c, i) => ({ chunkId: c.id, vector: vectors[i] })));
      done += chunks.length;
      options.progress?.(done);
    }
  }

  private load(accountId: string | null | undefined): Loaded {
    const key = accountId === undefined ? '*' : accountId === null ? '' : `=${accountId}`;
    const version = this.puts + this.index.generation * 1_000_003;
    const cached = this.cache.get(key);
    if (cached && cached.version === version) return cached;
    const { where, params } = filterClauses({ accountId });
    const rows = this.db.prepare(`select v.chunk_id as id, v.vector as vector from ${this.table} v join chunks c on c.id = v.chunk_id${where.length ? ` where ${where.join(' and ')}` : ''} order by v.chunk_id`).all(...params);
    const ids = new Int32Array(rows.length);
    const matrix = new Float32Array(rows.length * this.dims);
    rows.forEach((row, i) => {
      ids[i] = Number(row.id);
      matrix.set(blobToVector(row.vector as Uint8Array), i * this.dims);
    });
    const loaded = { ids, matrix, dims: this.dims, version };
    this.cache.set(key, loaded);
    return loaded;
  }

  /** The nearest chunks to a query vector, by cosine, within the filters. */
  search(query: Float32Array, filters: ChunkFilters = {}, limit = CANDIDATES): VectorHit[] {
    const loaded = this.load(filters.accountId);
    const allowed = this.allowedIds(filters);
    const hits: VectorHit[] = [];
    for (let i = 0; i < loaded.ids.length; i++) {
      const id = loaded.ids[i];
      if (allowed && !allowed.has(id)) continue;
      hits.push({ chunkId: id, score: dot(query, loaded.matrix.subarray(i * loaded.dims, (i + 1) * loaded.dims)) });
    }
    hits.sort((a, b) => b.score - a.score || a.chunkId - b.chunkId);
    return hits.slice(0, Math.max(1, limit));
  }

  /** The chunk ids the filters beyond the account allow, or null when every chunk does. */
  private allowedIds(filters: ChunkFilters): Set<number> | null {
    const rest: ChunkFilters = { ...filters, accountId: undefined };
    const { where, params } = filterClauses(rest);
    if (!where.length) return null;
    return new Set(this.db.prepare(`select c.id from chunks c where ${where.join(' and ')}`).all(...params).map((row) => Number(row.id)));
  }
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
