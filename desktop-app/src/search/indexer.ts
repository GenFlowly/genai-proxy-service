import fs from 'fs';
import path from 'path';
import { parseNote } from '../agent-data/frontmatter';
import { MAX_PAGE, MAX_WINDOW } from '../agent-data/historyIndex';
import type { ImportedConversation } from '../agent-data/model';
import type { AgentDataStore, WorkspaceRecord } from '../agent-data/store';
import { ChunkIndex, hashText } from './chunks';

export interface IndexAgentDataOptions {
  /** Where the pass stands: conversations first, then notes. */
  progress?(progress: { phase: 'indexing conversations' | 'indexing notes'; done: number; total: number }): void;
  cancelled?(): boolean;
  now?(): Date;
  /** How many conversations go by between yields to the event loop. */
  yieldEvery?: number;
}

export interface IndexAgentDataResult {
  conversations: number;
  turns: number;
  notes: number;
  chunks: number;
  /** Sources already in as they are, left alone. */
  skipped: number;
  removed: number;
  cancelled: boolean;
}

const NOTE_KINDS = ['memory', 'learned', 'instructions'] as const;

/** A note's id in the index: its path within the agent data folder, so a moved folder keeps its index. */
export function noteSourceId(store: AgentDataStore, file: string): string {
  return path.relative(store.paths.root, file).split(path.sep).join('/');
}

function yieldNow(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function* everyConversation(store: AgentDataStore): Generator<ImportedConversation> {
  for (let offset = 0; ; offset += MAX_PAGE) {
    const page = store.index.listConversations({ offset, limit: MAX_PAGE });
    yield* page.items;
    if (page.items.length < MAX_PAGE) return;
  }
}

/**
 * Brings the chunk index up to date with the agent data folder: every imported or recorded
 * conversation's turns, and every note in the global and workspace folders. The import worker runs
 * it after each import; a turn or a note already in with the same text is skipped, and what is
 * gone from the folder is taken out. The agent data folder's data belongs to no account.
 */
export async function indexAgentData(store: AgentDataStore, index: ChunkIndex, options: IndexAgentDataOptions = {}): Promise<IndexAgentDataResult> {
  const result: IndexAgentDataResult = { conversations: 0, turns: 0, notes: 0, chunks: 0, skipped: 0, removed: 0, cancelled: false };
  const now = () => (options.now ?? (() => new Date()))().toISOString();
  const cancelled = options.cancelled ?? (() => false);
  const yieldEvery = options.yieldEvery ?? 10;
  const total = store.index.listConversations({ limit: 1 }).total;
  const present = new Set<string>();
  let done = 0;
  for (const conversation of everyConversation(store)) {
    if (cancelled()) {
      result.cancelled = true;
      return result;
    }
    present.add(conversation.id);
    const indexed = index.indexedRefs('turn', conversation.id);
    const source = { sourceId: conversation.id, accountId: null, workspaceId: conversation.folderId, vendor: conversation.vendor, createdAt: conversation.startedAt };
    const seen = new Set<string>();
    let changed = false;
    for (let from = 1; from <= Math.max(1, conversation.turns); from += MAX_WINDOW) {
      const turns = store.index.turns(conversation.id, from, from + MAX_WINDOW - 1);
      for (const turn of turns) {
        const ref = String(turn.seq);
        seen.add(ref);
        if (indexed.get(ref) === hashText(turn.text)) {
          result.skipped++;
          continue;
        }
        const outcome = index.indexTurn(source, turn, now());
        result.turns++;
        result.chunks += outcome.chunks;
        changed = true;
      }
      if (turns.length < MAX_WINDOW) break;
    }
    const gone = [...indexed.keys()].filter((ref) => !seen.has(ref));
    if (gone.length) {
      index.removeRefs('turn', conversation.id, gone);
      result.removed += gone.length;
      changed = true;
    }
    if (changed) result.conversations++;
    done++;
    options.progress?.({ phase: 'indexing conversations', done, total });
    if (done % yieldEvery === 0) await yieldNow();
  }
  for (const sourceId of index.sourceIds('turn')) {
    if (present.has(sourceId)) continue;
    result.removed += index.removeSource('turn', sourceId);
  }
  await indexNotes(store, index, result, options, now);
  return result;
}

async function indexNotes(store: AgentDataStore, index: ChunkIndex, result: IndexAgentDataResult, options: IndexAgentDataOptions, now: () => string): Promise<void> {
  const cancelled = options.cancelled ?? (() => false);
  const records: WorkspaceRecord[] = [store.global, ...store.workspaces()];
  const notes = records.flatMap((record) => NOTE_KINDS.flatMap((kind) => store.listNotes(store.notesDir(record, kind)).map((note) => ({ record, note }))));
  const present = new Set<string>();
  let done = 0;
  for (const { record, note } of notes) {
    if (cancelled()) {
      result.cancelled = true;
      return;
    }
    const sourceId = noteSourceId(store, note.path);
    present.add(sourceId);
    const mtimeMs = Date.parse(note.modifiedAt);
    if (index.hasNote(sourceId, note.bytes, mtimeMs)) result.skipped++;
    else {
      let text: string;
      try {
        text = fs.readFileSync(note.path, 'utf8');
      } catch {
        continue;
      }
      const { frontmatter, body } = parseNote(text);
      const vendor = frontmatter?.fields.source?.split(' ')[0] || 'unbiase';
      const outcome = index.indexNote({ sourceId, accountId: null, workspaceId: record.id, vendor, createdAt: note.modifiedAt }, { text: body, size: note.bytes, mtimeMs }, now());
      if (outcome.skipped) result.skipped++;
      else {
        result.notes++;
        result.chunks += outcome.chunks;
      }
    }
    done++;
    options.progress?.({ phase: 'indexing notes', done, total: notes.length });
    if (done % (options.yieldEvery ?? 10) === 0) await yieldNow();
  }
  for (const sourceId of index.sourceIds('note')) {
    if (present.has(sourceId)) continue;
    result.removed += index.removeSource('note', sourceId);
  }
}
