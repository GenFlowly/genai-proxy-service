import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { AgentDataDocument, EngineSearch } from '../engine/search';
import { parseNote } from './frontmatter';
import { MAX_PAGE, MAX_WINDOW } from './historyIndex';
import type { ImportedConversation } from './model';
import type { AgentDataStore, WorkspaceRecord } from './store';
import { describeError } from '../runner/log';

export interface FeedOptions {
  cancelled?(): boolean;
  /** Documents sent per call. */
  batch?: number;
}

export interface FeedResult {
  conversations: number;
  turns: number;
  notes: number;
  /** Documents already in as they are, never sent. */
  skipped: number;
  removed: number;
  cancelled: boolean;
}

const NOTE_KINDS = ['memory', 'learned', 'instructions'] as const;
const BATCH = 100;

/** A note's id in the index: its path within the agent data folder, so a moved folder keeps its index. */
export function noteSourceId(store: AgentDataStore, file: string): string {
  return path.relative(store.paths.root, file).split(path.sep).join('/');
}

function textRev(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function* everyConversation(store: AgentDataStore): Generator<ImportedConversation> {
  for (let offset = 0; ; offset += MAX_PAGE) {
    const page = store.index.listConversations({ offset, limit: MAX_PAGE });
    yield* page.items;
    if (page.items.length < MAX_PAGE) return;
  }
}

/**
 * Brings the sidecar's index up to date with the agent data folder (I-9 rule 22): every imported
 * or recorded conversation's turns, and every note in the global and workspace folders. The
 * sidecar keeps each document's rev (a turn's text hash, a note's size and mtime), so only what
 * changed is sent, and what is gone from the folder is taken out. The folder's data belongs to
 * no account and is never synced.
 */
export async function feedAgentData(store: AgentDataStore, search: EngineSearch, options: FeedOptions = {}): Promise<FeedResult> {
  const result: FeedResult = { conversations: 0, turns: 0, notes: 0, skipped: 0, removed: 0, cancelled: false };
  const cancelled = options.cancelled ?? (() => false);
  const size = options.batch ?? BATCH;
  let pending: AgentDataDocument[] = [];
  const flush = async (kind: 'turn' | 'note') => {
    if (!pending.length) return;
    const batch = pending;
    pending = [];
    await search.documents(kind, batch);
  };

  const turnRevs = await search.revs('turn');
  const present: string[] = [];
  for (const conversation of everyConversation(store)) {
    if (cancelled()) return { ...result, cancelled: true };
    let changed = false;
    for (let from = 1; from <= Math.max(1, conversation.turns); from += MAX_WINDOW) {
      const turns = store.index.turns(conversation.id, from, from + MAX_WINDOW - 1);
      for (const turn of turns) {
        const id = `${conversation.id}:${turn.seq}`;
        present.push(id);
        const rev = textRev(turn.text);
        if (turnRevs.get(id) === rev) {
          result.skipped++;
          continue;
        }
        pending.push({ rev, text: turn.text, conversationId: conversation.id, seq: turn.seq, workspaceId: conversation.folderId, vendor: conversation.vendor, createdAt: turn.at ?? conversation.startedAt, title: conversation.title });
        result.turns++;
        changed = true;
        if (pending.length >= size) await flush('turn');
      }
      if (turns.length < MAX_WINDOW) break;
    }
    if (changed) result.conversations++;
  }
  await flush('turn');
  if (cancelled()) return { ...result, cancelled: true };
  result.removed += await search.keep('turn', present);

  const noteRevs = await search.revs('note');
  const records: WorkspaceRecord[] = [store.global, ...store.workspaces()];
  const notes: string[] = [];
  for (const record of records) {
    for (const kind of NOTE_KINDS) {
      for (const note of store.listNotes(store.notesDir(record, kind))) {
        if (cancelled()) return { ...result, cancelled: true };
        const id = noteSourceId(store, note.path);
        notes.push(id);
        const rev = `${note.bytes}:${Math.floor(Date.parse(note.modifiedAt))}`;
        if (noteRevs.get(id) === rev) {
          result.skipped++;
          continue;
        }
        let text: string;
        try {
          text = fs.readFileSync(note.path, 'utf8');
        } catch {
          continue;
        }
        const { frontmatter, body } = parseNote(text);
        const vendor = frontmatter?.fields.source?.split(' ')[0] || 'unbiase';
        pending.push({ rev, text: body, path: id, workspaceId: record.id, vendor, createdAt: note.modifiedAt, title: frontmatter?.fields.name ?? note.name });
        result.notes++;
        if (pending.length >= size) await flush('note');
      }
    }
  }
  await flush('note');
  result.removed += await search.keep('note', notes);
  return result;
}

/**
 * Runs the feed after the app starts and after every import, one at a time: a feed asked for while
 * one runs is run once more after it. A feed that fails (the sidecar isn't up yet) is tried again
 * on the next ask.
 */
export class AgentDataFeed {
  private running: Promise<void> | null = null;
  private again = false;
  private stopped = false;

  constructor(private readonly store: AgentDataStore, private readonly search: EngineSearch, private readonly log: (event: string, fields: Record<string, unknown>) => void) {}

  run(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        try {
          const result = await feedAgentData(this.store, this.search, { cancelled: () => this.stopped });
          this.log('search sources indexed', { ...result });
        } catch (error) {
          this.log('search sources failed', { error: describeError(error) });
        }
      } while (this.again && !this.stopped);
    })().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.running;
  }
}
