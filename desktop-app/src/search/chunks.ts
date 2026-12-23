import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { restrictSqliteFileModes } from '../store/sqliteFileModes';
import { chunkNote, chunkTurn, identifiers, TextChunk } from './chunker';

/** Where a chunk's text came from: an imported turn, a Build message, or a note in the agent data folder. */
export type ChunkKind = 'turn' | 'message' | 'note';

/** What every chunk of one source shares. */
export interface ChunkSource {
  kind: ChunkKind;
  /** The conversation id for turns and messages; the note's path, relative to the agent data folder, for notes. */
  sourceId: string;
  /** Null for the agent data folder's own data; the account's id for Build messages. */
  accountId: string | null;
  workspaceId: string;
  vendor: string;
  createdAt: string | null;
}

export interface Chunk extends ChunkSource {
  id: number;
  /** The turn's seq, the message's id, or the note's section number. */
  sourceRef: string;
  text: string;
  tokens: number;
}

/** Narrows a search, each in SQL. An account of null is the agent data folder's own data; undefined is any. */
export interface ChunkFilters {
  accountId?: string | null;
  workspaceId?: string;
  vendor?: string;
  kind?: ChunkKind;
  /** ISO instants, UTC, inclusive. */
  from?: string;
  to?: string;
}

export interface KeywordHit {
  chunkId: number;
  kind: ChunkKind;
  sourceId: string;
  sourceRef: string;
  workspaceId: string;
  vendor: string;
  accountId: string | null;
  createdAt: string | null;
  /** Higher is better: the negated bm25 of the index that found it. */
  score: number;
  /** The matching part of the text with the first match in [brackets]. */
  snippet: string;
  /** Which index found it: the word index, or the trigram index over identifiers. */
  matchedBy: 'words' | 'trigram';
}

/** What indexing one source did. */
export interface IndexOutcome {
  chunks: number;
  skipped: boolean;
}

export const MAX_HITS = 200;

/**
 * The word index carries the chunk's text and a column of filter tokens (its workspace, vendor,
 * kind, account, month and day), so a filtered search narrows inside the index instead of joining
 * every match. The trigram index holds each chunk's identifiers and the same tokens, each between
 * bars so a trigram phrase matches a whole token only.
 */
const SCHEMA = `
create table if not exists chunks (
  id integer primary key,
  account_id text,
  workspace_id text not null,
  kind text not null,
  source_id text not null,
  source_ref text not null,
  vendor text not null,
  created_at text,
  text text not null,
  tokens integer not null,
  meta text not null
);
create index if not exists chunks_source on chunks(kind, source_id);
create index if not exists chunks_filters on chunks(workspace_id, vendor, kind, created_at);
create index if not exists chunks_created on chunks(created_at);
create virtual table if not exists chunks_fts using fts5(text, meta, content='chunks', content_rowid='id', tokenize="unicode61 tokenchars '_'");
create trigger if not exists chunks_ai after insert on chunks begin
  insert into chunks_fts(rowid, text, meta) values (new.id, new.text, new.meta);
end;
create trigger if not exists chunks_ad after delete on chunks begin
  insert into chunks_fts(chunks_fts, rowid, text, meta) values ('delete', old.id, old.text, old.meta);
end;
create virtual table if not exists chunks_trigram using fts5(idents, meta, tokenize='trigram');
create table if not exists chunk_sources (
  kind text not null,
  source_key text not null,
  source_id text not null,
  size integer not null,
  mtime_ms integer,
  hash text not null,
  chunks integer not null,
  indexed_at text not null,
  primary key (kind, source_key)
);
create index if not exists chunk_sources_source on chunk_sources(kind, source_id);
create table if not exists search_settings (
  key text primary key,
  value text not null
);
`;

function str(value: SQLOutputValue): string | null {
  return value === null || value === undefined ? null : String(value);
}

export function hashText(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function words(query: string): string[] {
  return query.split(/\s+/).map((word) => word.replace(/["*]/g, '').trim()).filter(Boolean);
}

/** The words as an FTS5 query over the text column: each quoted, all required, the last prefix-matched. */
export function wordsQuery(query: string): string {
  const list = words(query);
  return list.length ? `text : (${list.map((word, i) => (i === list.length - 1 ? `"${word}"*` : `"${word}"`)).join(' ')})` : '';
}

/** The words of three or more characters as a trigram query over the identifiers column, all required. */
export function trigramQuery(query: string): string {
  const list = words(query).filter((word) => word.length >= 3);
  return list.length ? `idents : (${list.map((word) => `"${word}"`).join(' ')})` : '';
}

/** A value as one filter token: anything but letters and digits becomes an underscore. */
function token(prefix: string, value: string | null | undefined): string {
  return `${prefix}_${value === null || value === undefined ? 'none' : value.replace(/[^A-Za-z0-9]/g, '_')}`;
}

/** A chunk's filter tokens: its workspace, vendor, kind, account, and the UTC month and day it was created. */
export function metaTokens(source: ChunkSource): string[] {
  const day = source.createdAt?.slice(0, 10);
  const valid = day && /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : null;
  return [token('ws', source.workspaceId), token('vendor', source.vendor), token('kind', source.kind), token('acct', source.accountId), token('m', valid?.slice(0, 7) ?? null), token('d', valid)];
}

function dayAfter(day: string): string {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

function lastDayOfMonth(day: string): string {
  const date = new Date(`${day.slice(0, 7)}-01T00:00:00.000Z`);
  date.setUTCMonth(date.getUTCMonth() + 1);
  date.setUTCDate(0);
  return date.toISOString().slice(0, 10);
}

/** The month and day tokens of an inclusive range of days: whole months as months, the rest as days. */
export function dateTokens(fromDay: string, toDay: string): string[] {
  const out: string[] = [];
  let day = fromDay;
  let guard = 0;
  while (day <= toDay && guard++ < 40_000) {
    const monthEnd = lastDayOfMonth(day);
    if (day.endsWith('-01') && monthEnd <= toDay) {
      out.push(token('m', day.slice(0, 7)));
      day = dayAfter(monthEnd);
    } else {
      out.push(token('d', day));
      day = dayAfter(day);
    }
  }
  return out;
}

/** Marks the first matching word of the query in a window of the text. */
export function snippetAround(text: string, query: string, window = 160): string {
  const flat = text.replace(/\s+/g, ' ');
  const lower = flat.toLowerCase();
  const list = words(query).sort((a, b) => b.length - a.length);
  let at = -1;
  let hit = '';
  for (const word of list) {
    const found = lower.indexOf(word.toLowerCase());
    if (found >= 0 && (at < 0 || found < at)) {
      at = found;
      hit = word;
    }
  }
  if (at < 0) return flat.length > window ? `${flat.slice(0, window)}…` : flat;
  const start = Math.max(0, at - Math.floor(window / 3));
  const end = Math.min(flat.length, at + hit.length + Math.floor((window * 2) / 3));
  const marked = `${flat.slice(start, at)}[${flat.slice(at, at + hit.length)}]${flat.slice(at + hit.length, end)}`;
  return `${start > 0 ? '…' : ''}${marked}${end < flat.length ? '…' : ''}`;
}

function chunkFrom(row: Record<string, SQLOutputValue>): Chunk {
  return {
    id: Number(row.id),
    accountId: str(row.account_id),
    workspaceId: String(row.workspace_id),
    kind: String(row.kind) as ChunkKind,
    sourceId: String(row.source_id),
    sourceRef: String(row.source_ref),
    vendor: String(row.vendor),
    createdAt: str(row.created_at),
    text: String(row.text),
    tokens: Number(row.tokens),
  };
}

/** The filters as a where clause over the chunks table aliased c, and its parameters. */
export function filterClauses(filters: ChunkFilters, alias = 'c'): { where: string[]; params: (string | number)[] } {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (filters.accountId === null) where.push(`${alias}.account_id is null`);
  else if (filters.accountId !== undefined) {
    where.push(`${alias}.account_id = ?`);
    params.push(filters.accountId);
  }
  for (const [column, value] of [['workspace_id', filters.workspaceId], ['vendor', filters.vendor], ['kind', filters.kind]] as const) {
    if (value === undefined) continue;
    where.push(`${alias}.${column} = ?`);
    params.push(value);
  }
  if (filters.from) {
    where.push(`${alias}.created_at >= ?`);
    params.push(filters.from);
  }
  if (filters.to) {
    where.push(`${alias}.created_at <= ?`);
    params.push(filters.to);
  }
  return { where, params };
}

/**
 * The search index over everything the app holds as text: imported turns, Build messages and notes,
 * cut into chunks, with a word index (FTS5, bm25) and a trigram index over the identifiers in each
 * chunk for names like useVersionedDraft. It lives in the agent data folder's index.sqlite, on a
 * connection of its own, and remembers each source's hash so indexing a source again is a no-op
 * when nothing changed.
 */
export class ChunkIndex {
  readonly db: DatabaseSync;

  /** Goes up with every change to the chunks, so what is held in memory over them knows to reload. */
  generation = 0;

  private depth = 0;
  private readonly removeListeners: ((ids: number[]) => void)[] = [];

  constructor(readonly file: string) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('pragma journal_mode = wal');
    this.db.exec('pragma busy_timeout = 5000');
    this.db.exec('pragma foreign_keys = on');
    this.db.exec(SCHEMA);
    restrictSqliteFileModes(file);
  }

  close(): void {
    this.db.close();
  }

  /** Runs fn in one transaction; inside another, it joins it. */
  private transaction<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.db.exec('begin immediate');
    this.depth++;
    try {
      const result = fn();
      this.db.exec('commit');
      return result;
    } catch (error) {
      this.db.exec('rollback');
      throw error;
    } finally {
      this.depth--;
    }
  }

  /** Whether this source, as hashed, is already in. */
  private unchanged(kind: ChunkKind, sourceKey: string, hash: string): boolean {
    const row = this.db.prepare('select hash from chunk_sources where kind = ? and source_key = ?').get(kind, sourceKey);
    return !!row && String(row.hash) === hash;
  }

  private insertChunks(source: ChunkSource, refOf: (i: number) => string, pieces: TextChunk[]): void {
    const insert = this.db.prepare('insert into chunks (account_id, workspace_id, kind, source_id, source_ref, vendor, created_at, text, tokens, meta) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    const trigram = this.db.prepare('insert into chunks_trigram (rowid, idents, meta) values (?, ?, ?)');
    const meta = metaTokens(source);
    pieces.forEach((piece, i) => {
      const id = Number(insert.run(source.accountId, source.workspaceId, source.kind, source.sourceId, refOf(i), source.vendor, source.createdAt, piece.text, piece.tokens, meta.join(' ')).lastInsertRowid);
      const names = identifiers(piece.text);
      if (names.length) trigram.run(id, names.join(' '), meta.map((t) => `|${t}|`).join(' '));
    });
  }

  private recordSource(source: ChunkSource, sourceKey: string, state: { size: number; mtimeMs: number | null; hash: string }, chunks: number, now: string): void {
    this.db.prepare(`insert into chunk_sources (kind, source_key, source_id, size, mtime_ms, hash, chunks, indexed_at) values (?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(kind, source_key) do update set source_id = excluded.source_id, size = excluded.size, mtime_ms = excluded.mtime_ms, hash = excluded.hash, chunks = excluded.chunks, indexed_at = excluded.indexed_at`)
      .run(source.kind, sourceKey, source.sourceId, state.size, state.mtimeMs, state.hash, chunks, now);
  }

  private replaceRef(source: ChunkSource, sourceKey: string, sourceRef: string, pieces: TextChunk[], state: { size: number; mtimeMs: number | null; hash: string }, now: string): IndexOutcome {
    return this.transaction(() => {
      this.deleteChunks(this.db.prepare('select id from chunks where kind = ? and source_id = ? and source_ref = ?').all(source.kind, source.sourceId, sourceRef).map((row) => Number(row.id)));
      this.insertChunks(source, () => sourceRef, pieces);
      this.recordSource(source, sourceKey, state, pieces.length, now);
      this.generation++;
      return { chunks: pieces.length, skipped: false };
    });
  }

  private deleteChunks(ids: number[]): void {
    if (!ids.length) return;
    this.generation++;
    const chunk = this.db.prepare('delete from chunks where id = ?');
    const trigram = this.db.prepare('delete from chunks_trigram where rowid = ?');
    for (const id of ids) {
      chunk.run(id);
      trigram.run(id);
    }
    for (const listener of this.removeListeners) listener(ids);
  }

  /** Hears the ids of chunks this connection deletes, so what holds their vectors in memory can drop them. Returns the unsubscribe. */
  onRemove(listener: (ids: number[]) => void): () => void {
    this.removeListeners.push(listener);
    return () => {
      const at = this.removeListeners.indexOf(listener);
      if (at >= 0) this.removeListeners.splice(at, 1);
    };
  }

  /** How many chunks of each kind are in, within the filters. */
  countByKind(filters: ChunkFilters = {}): Record<ChunkKind, number> {
    const { where, params } = filterClauses(filters);
    const out: Record<ChunkKind, number> = { turn: 0, message: 0, note: 0 };
    for (const row of this.db.prepare(`select kind, count(*) as n from chunks c ${where.length ? `where ${where.join(' and ')}` : ''} group by kind`).all(...params)) {
      out[String(row.kind) as ChunkKind] = Number(row.n);
    }
    return out;
  }

  /** Indexes one turn of a conversation; the same text again is skipped. */
  indexTurn(source: Omit<ChunkSource, 'kind'>, turn: { seq: number; text: string; at?: string | null }, now = new Date().toISOString()): IndexOutcome {
    const key = `${source.sourceId}#${turn.seq}`;
    const hash = hashText(turn.text);
    if (this.unchanged('turn', key, hash)) return { chunks: 0, skipped: true };
    const full: ChunkSource = { ...source, kind: 'turn', createdAt: turn.at ?? source.createdAt };
    return this.replaceRef(full, key, String(turn.seq), chunkTurn(turn.text), { size: turn.text.length, mtimeMs: null, hash }, now);
  }

  /** Indexes one Build message; the same text again is skipped. */
  indexMessage(source: Omit<ChunkSource, 'kind'>, message: { id: string; text: string; at?: string | null }, now = new Date().toISOString()): IndexOutcome {
    const key = `${source.sourceId}#${message.id}`;
    const hash = hashText(message.text);
    if (this.unchanged('message', key, hash)) return { chunks: 0, skipped: true };
    const full: ChunkSource = { ...source, kind: 'message', createdAt: message.at ?? source.createdAt };
    return this.replaceRef(full, key, message.id, chunkTurn(message.text), { size: message.text.length, mtimeMs: null, hash }, now);
  }

  /**
   * Indexes a note from its text; with its size and mtime given, a note whose size and mtime match
   * the last indexing is skipped before its text is hashed.
   */
  indexNote(source: Omit<ChunkSource, 'kind'>, note: { text: string; size?: number; mtimeMs?: number }, now = new Date().toISOString()): IndexOutcome {
    const hash = hashText(note.text);
    if (this.unchanged('note', source.sourceId, hash)) return { chunks: 0, skipped: true };
    const full: ChunkSource = { ...source, kind: 'note' };
    return this.transaction(() => {
      this.removeSource('note', source.sourceId);
      const pieces = chunkNote(note.text);
      this.insertChunks(full, (i) => String(i + 1), pieces);
      this.recordSource(full, source.sourceId, { size: note.size ?? note.text.length, mtimeMs: note.mtimeMs ?? null, hash }, pieces.length, now);
      this.generation++;
      return { chunks: pieces.length, skipped: false };
    });
  }

  /** Whether a note with this size and mtime was indexed as it is now, without reading it. */
  hasNote(sourceId: string, size: number, mtimeMs: number): boolean {
    const row = this.db.prepare('select size, mtime_ms from chunk_sources where kind = ? and source_key = ?').get('note', sourceId);
    return !!row && Number(row.size) === size && row.mtime_ms !== null && Math.floor(Number(row.mtime_ms)) === Math.floor(mtimeMs);
  }

  /** Takes a whole source out: every chunk of a conversation or a note, and its records. */
  removeSource(kind: ChunkKind, sourceId: string): number {
    return this.transaction(() => {
      const ids = this.db.prepare('select id from chunks where kind = ? and source_id = ?').all(kind, sourceId).map((row) => Number(row.id));
      this.deleteChunks(ids);
      this.db.prepare('delete from chunk_sources where kind = ? and source_id = ?').run(kind, sourceId);
      return ids.length;
    });
  }

  /** The refs (turn seqs, message ids) this source has indexed, with each one's hash. */
  indexedRefs(kind: ChunkKind, sourceId: string): Map<string, string> {
    const out = new Map<string, string>();
    for (const row of this.db.prepare('select source_key, hash from chunk_sources where kind = ? and source_id = ?').all(kind, sourceId)) {
      out.set(String(row.source_key).slice(sourceId.length + 1), String(row.hash));
    }
    return out;
  }

  /** Takes out the refs of a source that are no longer in it. */
  removeRefs(kind: ChunkKind, sourceId: string, refs: string[]): void {
    if (!refs.length) return;
    this.transaction(() => {
      for (const ref of refs) {
        this.deleteChunks(this.db.prepare('select id from chunks where kind = ? and source_id = ? and source_ref = ?').all(kind, sourceId, ref).map((row) => Number(row.id)));
        this.db.prepare('delete from chunk_sources where kind = ? and source_key = ?').run(kind, `${sourceId}#${ref}`);
      }
    });
  }

  /** The sources of a kind that are indexed, for finding the ones that are gone. */
  sourceIds(kind: ChunkKind): string[] {
    return this.db.prepare('select distinct source_id from chunk_sources where kind = ?').all(kind).map((row) => String(row.source_id));
  }

  /** The Build conversations the index holds messages of, each with its account. */
  messageSources(): { accountId: string | null; sourceId: string }[] {
    return this.db.prepare("select distinct account_id, source_id from chunks where kind = 'message'").all().map((row) => ({ accountId: str(row.account_id), sourceId: String(row.source_id) }));
  }

  chunk(id: number): Chunk | null {
    const row = this.db.prepare('select * from chunks where id = ?').get(id);
    return row ? chunkFrom(row) : null;
  }

  chunks(ids: number[]): Chunk[] {
    if (!ids.length) return [];
    const rows = this.db.prepare(`select * from chunks where id in (${ids.map(() => '?').join(',')})`).all(...ids).map(chunkFrom);
    const byId = new Map(rows.map((c) => [c.id, c]));
    return ids.map((id) => byId.get(id)).filter((c): c is Chunk => !!c);
  }

  count(filters: ChunkFilters = {}): number {
    const { where, params } = filterClauses(filters);
    return Number(this.db.prepare(`select count(*) as n from chunks c ${where.length ? `where ${where.join(' and ')}` : ''}`).get(...params)?.n ?? 0);
  }

  /** The filters as FTS5 terms over the meta column, each token wrapped as the table wants it. */
  private metaQuery(filters: ChunkFilters, wrap: (t: string) => string): string[] {
    const terms: string[] = [];
    const one = (t: string) => `meta : "${wrap(t)}"`;
    if (filters.workspaceId !== undefined) terms.push(one(token('ws', filters.workspaceId)));
    if (filters.vendor !== undefined) terms.push(one(token('vendor', filters.vendor)));
    if (filters.kind !== undefined) terms.push(one(token('kind', filters.kind)));
    if (filters.accountId !== undefined) terms.push(one(token('acct', filters.accountId)));
    if (filters.from || filters.to) {
      const bounds = this.db.prepare('select min(created_at) as lo, max(created_at) as hi from chunks where created_at is not null').get();
      const lo = (filters.from ?? str(bounds?.lo ?? null) ?? '').slice(0, 10);
      const hi = (filters.to ?? str(bounds?.hi ?? null) ?? '').slice(0, 10);
      const days = lo && hi ? dateTokens(lo, hi) : [];
      terms.push(days.length ? `meta : (${days.map((t) => `"${wrap(t)}"`).join(' OR ')})` : 'meta : "none_none_none"');
    }
    return terms;
  }

  /**
   * Ranked keyword hits: the word index first (all words, the last as a prefix, bm25), and when
   * that leaves room, the trigram index over identifiers, so a part of a name finds it. The
   * filters narrow inside each index; the dates are checked once more on the rows.
   */
  keywordSearch(query: string, filters: ChunkFilters = {}, limit = 20): KeywordHit[] {
    const max = Math.max(1, Math.min(MAX_HITS, limit));
    const hits: KeywordHit[] = [];
    const seen = new Set<number>();
    const { where, params } = filterClauses(filters);
    const clause = where.length ? ` where ${where.join(' and ')}` : '';
    const candidates = filters.from || filters.to ? max * 2 : max;
    const run = (table: string, match: string, matchedBy: KeywordHit['matchedBy']) => {
      const rows = this.db.prepare(`select c.*, f.rank from (select rowid, bm25(${table}, 1.0, 0.0) as rank from ${table} where ${table} match ? order by rank limit ?) f
        join chunks c on c.id = f.rowid${clause} order by f.rank, c.id`).all(match, candidates, ...params);
      for (const row of rows) {
        const chunk = chunkFrom(row);
        if (seen.has(chunk.id)) continue;
        seen.add(chunk.id);
        hits.push({ ...this.hitOf(chunk), score: -Number(row.rank), snippet: snippetAround(chunk.text, query), matchedBy });
        if (hits.length >= max) break;
      }
    };
    const wordsMatch = wordsQuery(query);
    if (wordsMatch) run('chunks_fts', [wordsMatch, ...this.metaQuery(filters, (t) => t)].join(' AND '), 'words');
    const trigramMatch = hits.length < max ? trigramQuery(query) : '';
    if (trigramMatch) run('chunks_trigram', [trigramMatch, ...this.metaQuery(filters, (t) => `|${t}|`)].join(' AND '), 'trigram');
    return hits;
  }

  private hitOf(chunk: Chunk): Omit<KeywordHit, 'score' | 'snippet' | 'matchedBy'> {
    return { chunkId: chunk.id, kind: chunk.kind, sourceId: chunk.sourceId, sourceRef: chunk.sourceRef, workspaceId: chunk.workspaceId, vendor: chunk.vendor, accountId: chunk.accountId, createdAt: chunk.createdAt };
  }

  /** A setting of the search index, such as the active embedding model. */
  setting(key: string): string | null {
    return str(this.db.prepare('select value from search_settings where key = ?').get(key)?.value ?? null);
  }

  setSetting(key: string, value: string | null): void {
    if (value === null) this.db.prepare('delete from search_settings where key = ?').run(key);
    else this.db.prepare('insert into search_settings (key, value) values (?, ?) on conflict(key) do update set value = excluded.value').run(key, value);
  }
}
