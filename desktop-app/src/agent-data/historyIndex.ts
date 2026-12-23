import fs from 'fs';
import path from 'path';
import { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { restrictSqliteFileModes } from '../store/sqliteFileModes';
import type { AgentEvent } from '../adapters/types';
import { ConversationRecord, ConversationVendor, Counts, DataKind, emptyCounts, ImportedConversation, IndexedEvent, isConversationVendor, Turn, Vendor } from './model';

/** A vendor's file the store has taken in, and where its copy went. */
export interface FileState {
  vendor: Vendor;
  sourcePath: string;
  size: number;
  mtimeMs: number;
  sha256: string | null;
  copiedTo: string | null;
  conversationId: string | null;
  kind: DataKind | 'raw';
  importedAt: string;
}

export interface ConversationQuery {
  folderId?: string;
  vendor?: ConversationVendor;
  /** Words to find in titles and turns. */
  query?: string;
  offset?: number;
  limit?: number;
}

export interface ConversationPage {
  items: ImportedConversation[];
  total: number;
}

export const MAX_PAGE = 200;
export const MAX_WINDOW = 500;

const SCHEMA = `
create table if not exists conversations (
  id text primary key,
  vendor text not null,
  vendor_id text not null,
  folder_id text not null,
  title text not null,
  started_at text,
  ended_at text,
  turns integer not null default 0,
  model text,
  raw_path text,
  imported_at text not null
);
create index if not exists conversations_folder on conversations(folder_id, started_at desc);
create index if not exists conversations_vendor on conversations(vendor);
create table if not exists turns (
  conversation_id text not null references conversations(id) on delete cascade,
  seq integer not null,
  role text not null,
  text text not null,
  at text,
  primary key (conversation_id, seq)
);
create table if not exists events (
  conversation_id text not null references conversations(id) on delete cascade,
  seq integer not null,
  at text,
  type text not null,
  json text not null,
  primary key (conversation_id, seq)
);
create virtual table if not exists turns_fts using fts5(text, content='turns', content_rowid='rowid');
create trigger if not exists turns_ai after insert on turns begin
  insert into turns_fts(rowid, text) values (new.rowid, new.text);
end;
create trigger if not exists turns_ad after delete on turns begin
  insert into turns_fts(turns_fts, rowid, text) values ('delete', old.rowid, old.text);
end;
create table if not exists files (
  vendor text not null,
  source_path text not null,
  size integer not null,
  mtime_ms integer not null,
  sha256 text,
  copied_to text,
  conversation_id text,
  kind text not null,
  imported_at text not null,
  primary key (vendor, source_path)
);
create index if not exists files_conversation on files(conversation_id);
`;

function str(value: SQLOutputValue): string | null {
  return value === null || value === undefined ? null : String(value);
}

function conversationFrom(row: Record<string, SQLOutputValue>): ImportedConversation {
  const vendor = String(row.vendor);
  return {
    id: String(row.id),
    vendor: isConversationVendor(vendor) ? vendor : 'claude-code',
    vendorId: String(row.vendor_id),
    folderId: String(row.folder_id),
    title: String(row.title),
    startedAt: str(row.started_at),
    endedAt: str(row.ended_at),
    turns: Number(row.turns),
    model: str(row.model),
    rawPath: str(row.raw_path),
    importedAt: String(row.imported_at),
  };
}

/** Words as an FTS5 query: each quoted, all required, prefix-matched. */
export function ftsQuery(text: string): string {
  return text
    .split(/\s+/)
    .map((word) => word.replace(/"/g, '').trim())
    .filter(Boolean)
    .map((word) => `"${word}"*`)
    .join(' ');
}

/**
 * The index over everything imported and every run recorded: conversations with their turns and
 * events, full-text search over the turns, and which of a vendor's files the store already holds.
 * One SQLite file for the whole agent data folder, from Node's own SQLite.
 */
export class HistoryIndex {
  private readonly db: DatabaseSync;

  constructor(readonly file: string) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('pragma journal_mode = wal');
    this.db.exec('pragma foreign_keys = on');
    this.db.exec(SCHEMA);
    restrictSqliteFileModes(file);
  }

  close(): void {
    this.db.close();
  }

  fileState(vendor: Vendor, sourcePath: string): FileState | null {
    const row = this.db.prepare('select * from files where vendor = ? and source_path = ?').get(vendor, sourcePath);
    if (!row) return null;
    return {
      vendor,
      sourcePath,
      size: Number(row.size),
      mtimeMs: Number(row.mtime_ms),
      sha256: str(row.sha256),
      copiedTo: str(row.copied_to),
      conversationId: str(row.conversation_id),
      kind: String(row.kind) as FileState['kind'],
      importedAt: String(row.imported_at),
    };
  }

  /** Whether the store already holds this file as it is now. */
  hasFile(vendor: Vendor, sourcePath: string, size: number, mtimeMs: number): boolean {
    const state = this.fileState(vendor, sourcePath);
    return !!state && state.size === size && Math.floor(state.mtimeMs) === Math.floor(mtimeMs);
  }

  recordFile(state: Omit<FileState, 'importedAt'> & { importedAt?: string }): void {
    this.db.prepare(`insert into files (vendor, source_path, size, mtime_ms, sha256, copied_to, conversation_id, kind, imported_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(vendor, source_path) do update set size = excluded.size, mtime_ms = excluded.mtime_ms, sha256 = excluded.sha256,
        copied_to = excluded.copied_to, conversation_id = excluded.conversation_id, kind = excluded.kind, imported_at = excluded.imported_at`)
      .run(state.vendor, state.sourcePath, state.size, Math.floor(state.mtimeMs), state.sha256, state.copiedTo, state.conversationId, state.kind, state.importedAt ?? new Date().toISOString());
  }

  filesOf(vendor: Vendor): FileState[] {
    return this.db.prepare('select * from files where vendor = ?').all(vendor).map((row) => ({
      vendor,
      sourcePath: String(row.source_path),
      size: Number(row.size),
      mtimeMs: Number(row.mtime_ms),
      sha256: str(row.sha256),
      copiedTo: str(row.copied_to),
      conversationId: str(row.conversation_id),
      kind: String(row.kind) as FileState['kind'],
      importedAt: String(row.imported_at),
    }));
  }

  /** Puts a conversation in, replacing its turns and events if it was there. */
  upsertConversation(record: ConversationRecord, importedAt = new Date().toISOString()): void {
    const { conversation } = record;
    this.db.exec('begin');
    try {
      this.db.prepare('delete from turns where conversation_id = ?').run(conversation.id);
      this.db.prepare('delete from events where conversation_id = ?').run(conversation.id);
      this.db.prepare(`insert into conversations (id, vendor, vendor_id, folder_id, title, started_at, ended_at, turns, model, raw_path, imported_at)
        values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        on conflict(id) do update set vendor = excluded.vendor, vendor_id = excluded.vendor_id, folder_id = excluded.folder_id, title = excluded.title,
          started_at = excluded.started_at, ended_at = excluded.ended_at, turns = excluded.turns, model = excluded.model, raw_path = excluded.raw_path, imported_at = excluded.imported_at`)
        .run(conversation.id, conversation.vendor, conversation.vendorId, conversation.folderId, conversation.title, conversation.startedAt, conversation.endedAt,
          record.turns.length, conversation.model, conversation.rawPath, importedAt);
      const turn = this.db.prepare('insert into turns (conversation_id, seq, role, text, at) values (?, ?, ?, ?, ?)');
      record.turns.forEach((t, i) => turn.run(conversation.id, i + 1, t.role, t.text, t.at));
      const event = this.db.prepare('insert into events (conversation_id, seq, at, type, json) values (?, ?, ?, ?, ?)');
      record.events.forEach((e, i) => event.run(conversation.id, i + 1, e.at, e.event.type, JSON.stringify(e.event)));
      this.db.exec('commit');
    } catch (error) {
      this.db.exec('rollback');
      throw error;
    }
  }

  conversation(id: string): ImportedConversation | null {
    const row = this.db.prepare('select * from conversations where id = ?').get(id);
    return row ? conversationFrom(row) : null;
  }

  listConversations(query: ConversationQuery = {}): ConversationPage {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (query.folderId) {
      where.push('c.folder_id = ?');
      params.push(query.folderId);
    }
    if (query.vendor) {
      where.push('c.vendor = ?');
      params.push(query.vendor);
    }
    const words = query.query ? ftsQuery(query.query) : '';
    if (words) {
      where.push(`(c.id in (select t.conversation_id from turns_fts f join turns t on t.rowid = f.rowid where turns_fts match ?) or c.title like ?)`);
      params.push(words, `%${query.query!.trim()}%`);
    }
    const clause = where.length ? `where ${where.join(' and ')}` : '';
    const total = Number(this.db.prepare(`select count(*) as n from conversations c ${clause}`).get(...params)?.n ?? 0);
    const limit = Math.max(1, Math.min(MAX_PAGE, query.limit ?? 50));
    const offset = Math.max(0, query.offset ?? 0);
    const items = this.db.prepare(`select c.* from conversations c ${clause} order by coalesce(c.ended_at, c.started_at, c.imported_at) desc, c.id limit ? offset ?`)
      .all(...params, limit, offset).map(conversationFrom);
    return { items, total };
  }

  turns(id: string, from = 1, to = from + MAX_WINDOW - 1): Turn[] {
    const end = Math.min(to, from + MAX_WINDOW - 1);
    return this.db.prepare('select seq, role, text, at from turns where conversation_id = ? and seq between ? and ? order by seq').all(id, from, end)
      .map((row) => ({ seq: Number(row.seq), role: String(row.role) as Turn['role'], text: String(row.text), at: str(row.at) }));
  }

  events(id: string, from = 1, to = from + MAX_WINDOW - 1): IndexedEvent[] {
    const end = Math.min(to, from + MAX_WINDOW - 1);
    return this.db.prepare('select seq, at, json from events where conversation_id = ? and seq between ? and ? order by seq').all(id, from, end)
      .map((row) => ({ seq: Number(row.seq), at: str(row.at), event: JSON.parse(String(row.json)) as AgentEvent }));
  }

  eventCount(id: string): number {
    return Number(this.db.prepare('select count(*) as n from events where conversation_id = ?').get(id)?.n ?? 0);
  }

  /** Conversations per vendor. */
  countsByVendor(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const row of this.db.prepare('select vendor, count(*) as n from conversations group by vendor').all()) out[String(row.vendor)] = Number(row.n);
    return out;
  }

  /** Conversations per workspace record. */
  countsByFolder(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const row of this.db.prepare('select folder_id, count(*) as n from conversations group by folder_id').all()) out[String(row.folder_id)] = Number(row.n);
    return out;
  }

  /** What the store holds for a vendor, per kind, from its file records and conversations. */
  countsOf(vendor: Vendor): Counts {
    const counts = emptyCounts();
    counts.conversations = Number(this.db.prepare('select count(*) as n from conversations where vendor = ?').get(vendor)?.n ?? 0);
    for (const row of this.db.prepare("select kind, count(*) as n from files where vendor = ? and kind != 'raw' and kind != 'conversations' group by kind").all(vendor)) {
      const kind = String(row.kind) as DataKind;
      if (kind in counts) counts[kind] = Number(row.n);
    }
    return counts;
  }

  /** Takes a vendor's conversations and file records out; gives back the copies to delete. */
  deleteVendor(vendor: Vendor): string[] {
    const copies = this.filesOf(vendor).map((f) => f.copiedTo).filter((p): p is string => !!p);
    this.db.exec('begin');
    try {
      const ids = this.db.prepare('select id from conversations where vendor = ?').all(vendor).map((row) => String(row.id));
      const turns = this.db.prepare('delete from turns where conversation_id = ?');
      const events = this.db.prepare('delete from events where conversation_id = ?');
      for (const id of ids) {
        turns.run(id);
        events.run(id);
      }
      this.db.prepare('delete from conversations where vendor = ?').run(vendor);
      this.db.prepare('delete from files where vendor = ?').run(vendor);
      this.db.exec('commit');
    } catch (error) {
      this.db.exec('rollback');
      throw error;
    }
    return copies;
  }

  deleteConversation(id: string): void {
    this.db.exec('begin');
    try {
      this.db.prepare('delete from turns where conversation_id = ?').run(id);
      this.db.prepare('delete from events where conversation_id = ?').run(id);
      this.db.prepare('delete from conversations where id = ?').run(id);
      this.db.prepare('delete from files where conversation_id = ?').run(id);
      this.db.exec('commit');
    } catch (error) {
      this.db.exec('rollback');
      throw error;
    }
  }
}
