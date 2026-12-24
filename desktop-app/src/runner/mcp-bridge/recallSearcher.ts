import fs from 'fs';
import path from 'path';
import { parseNote } from '../../agent-data/frontmatter';
import { VENDOR_NAMES, Vendor } from '../../agent-data/model';
import type { AgentDataStore } from '../../agent-data/store';
import type { AgentDataHit, AgentDataKind, EngineSearch } from '../../engine/search';
import { RECALL_READ_CHARS, RECALL_SNIPPET_CHARS, RecallFilters, RecallHit, RecallKind, RecallText, Searcher } from './recall';

/** A ref names a turn by its conversation and seq, or a note by its path within the agent data folder. */
const TURN_REF = /^turn:(\d+):(.+)$/;
const NOTE_REF = /^note:(.+)$/;

export function turnRef(conversationId: string, seq: number | string): string {
  return `turn:${seq}:${conversationId}`;
}

export function noteRef(sourceId: string): string {
  return `note:${sourceId}`;
}

const CHUNK_KINDS: Record<RecallKind, AgentDataKind> = { conversation: 'turn', note: 'note' };

/** What a hit is made of: a chunk of a turn or a note, as the sidecar answers it. */
export type RecallChunk = Pick<AgentDataHit, 'kind' | 'sourceId' | 'sourceRef' | 'workspaceId' | 'createdAt' | 'text'>;

function words(query: string): string[] {
  return query.split(/\s+/).map((word) => word.replace(/["*]/g, '').trim()).filter(Boolean);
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

/** The kind of note a path in the agent data folder names, for the hit's source line. */
function noteKind(sourceId: string): string {
  if (/\/memory\/learned\//.test(sourceId)) return 'learned note';
  if (/\/instructions\//.test(sourceId)) return 'instruction';
  return 'memory note';
}

/** Whether a note's path lies in one of the records the run may see: global/… or workspaces/<id>/…. */
function noteInScope(sourceId: string, workspaceIds: readonly string[]): boolean {
  const parts = sourceId.split('/');
  if (parts.some((p) => p === '..' || p === '' || p === '.')) return false;
  if (parts[0] === 'global') return workspaceIds.includes('global');
  return parts[0] === 'workspaces' && parts.length > 2 && workspaceIds.includes(parts[1]);
}

function vendorName(vendor: string): string {
  if (vendor === 'unbiase') return 'Unbiase Code';
  return VENDOR_NAMES[vendor as Vendor] ?? vendor;
}

function day(at: string | null): string {
  return at && /^\d{4}-\d{2}-\d{2}/.test(at) ? at.slice(0, 10) : 'undated';
}

/** What a searcher reads of a hit: the turn's or note's source line and the ref, and a window of its text for read_memory. */
export interface RecallReaders {
  /** The hit for a chunk within the records the run may see; null when the chunk is out of scope or its source is gone. */
  hitFor(chunk: RecallChunk, query: string, workspaceIds: readonly string[]): RecallHit | null;
  read(ref: string, offset: number, filters: Pick<RecallFilters, 'workspaceIds'>): Promise<RecallText | null>;
}

/**
 * The readers both searchers share: a conversation's title from the history index, a note's name
 * from its file, both inside the agent data folder and never a file outside it; and read_memory's
 * window of a turn or a note by its ref.
 */
export function recallReaders(store: AgentDataStore): RecallReaders {
  const noteFile = (sourceId: string, workspaceIds: readonly string[]): string | null => {
    if (!noteInScope(sourceId, workspaceIds)) return null;
    const file = path.resolve(store.paths.root, ...sourceId.split('/'));
    return file.startsWith(`${store.paths.root}${path.sep}`) && /\.md$/i.test(file) ? file : null;
  };

  const noteSource = (sourceId: string, workspaceIds: readonly string[]): { source: string; body: string } | null => {
    const file = noteFile(sourceId, workspaceIds);
    if (!file) return null;
    let raw: string;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      return null;
    }
    const { frontmatter, body } = parseNote(raw);
    const name = frontmatter?.fields.name ?? path.basename(file).replace(/\.md$/i, '');
    return { source: `${name} (${noteKind(sourceId)})`, body: body.trim() };
  };

  const turnSource = (conversationId: string, workspaceIds: readonly string[], at: string | null): string | null => {
    const conversation = store.index.conversation(conversationId);
    if (!conversation || !workspaceIds.includes(conversation.folderId)) return null;
    return `${conversation.title} (${vendorName(conversation.vendor)}, ${day(at ?? conversation.startedAt)})`;
  };

  return {
    hitFor(chunk: RecallChunk, query: string, workspaceIds: readonly string[]): RecallHit | null {
      const snippet = snippetAround(chunk.text, query, RECALL_SNIPPET_CHARS - 2).slice(0, RECALL_SNIPPET_CHARS);
      if (chunk.kind === 'turn') {
        const source = turnSource(chunk.sourceId, workspaceIds, chunk.createdAt);
        return source ? { ref: turnRef(chunk.sourceId, chunk.sourceRef), kind: 'conversation', source, snippet, at: chunk.createdAt } : null;
      }
      if (chunk.kind === 'note') {
        const note = noteSource(chunk.sourceId, workspaceIds);
        return note ? { ref: noteRef(chunk.sourceId), kind: 'note', source: note.source, snippet, at: chunk.createdAt } : null;
      }
      return null;
    },

    async read(ref: string, offset: number, filters: Pick<RecallFilters, 'workspaceIds'>): Promise<RecallText | null> {
      const turn = TURN_REF.exec(ref);
      if (turn) {
        const [, seq, conversationId] = turn;
        const source = turnSource(conversationId, filters.workspaceIds, null);
        if (!source) return null;
        const [found] = store.index.turns(conversationId, Number(seq), Number(seq));
        if (!found) return null;
        const start = Math.min(offset, found.text.length);
        return { ref, source, text: found.text.slice(start, start + RECALL_READ_CHARS), offset: start, total: found.text.length };
      }
      const note = NOTE_REF.exec(ref);
      if (note) {
        const found = noteSource(note[1], filters.workspaceIds);
        if (!found) return null;
        const start = Math.min(offset, found.body.length);
        return { ref, source: found.source, text: found.body.slice(start, start + RECALL_READ_CHARS), offset: start, total: found.body.length };
      }
      return null;
    },
  };
}

/** The chunk kind a recall kind filter asks for. */
export function chunkKindOf(kind: RecallKind | undefined): AgentDataKind | undefined {
  return kind ? CHUNK_KINDS[kind] : undefined;
}

/**
 * The recall tools' searcher (UA-477, UA-620): the sidecar's hybrid search over the agent data
 * folder, by words and by meaning, within the workspace records the job may see. It reads the
 * conversations' titles from the history index and a note's name from its file, both inside the
 * agent data folder, and never a file outside it. With the sidecar down a search finds nothing.
 */
export function engineSearcher(store: AgentDataStore, search: Pick<EngineSearch, 'query'>, readers: RecallReaders = recallReaders(store)): Searcher {
  return {
    async search(query: string, filters: RecallFilters, limit: number): Promise<RecallHit[]> {
      const kind = chunkKindOf(filters.kind);
      let found: AgentDataHit[];
      try {
        found = (await search.query(query, { workspaceIds: [...filters.workspaceIds], ...(kind && { kinds: [kind] }), limit: limit * 2 })).hits;
      } catch {
        return [];
      }
      const hits: RecallHit[] = [];
      const seen = new Set<string>();
      for (const chunk of found) {
        if (!filters.workspaceIds.includes(chunk.workspaceId) || (kind && chunk.kind !== kind)) continue;
        const made = readers.hitFor(chunk, query, filters.workspaceIds);
        if (!made || seen.has(made.ref)) continue;
        seen.add(made.ref);
        hits.push(made);
        if (hits.length >= limit) break;
      }
      return hits;
    },
    read: (ref, offset, filters) => readers.read(ref, offset, filters),
  };
}
