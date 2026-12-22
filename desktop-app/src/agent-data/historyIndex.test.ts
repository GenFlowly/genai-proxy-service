import fs from 'fs';
import os from 'os';
import path from 'path';
import { ftsQuery, HistoryIndex } from './historyIndex';
import type { ConversationRecord } from './model';

function record(id: string, text: string, folderId = 'f1', vendor: ConversationRecord['conversation']['vendor'] = 'claude-code'): ConversationRecord {
  return {
    conversation: { id: `${vendor}:${id}`, vendor, vendorId: id, folderId, title: `Title ${id}`, startedAt: `2026-12-0${id.length % 9}T10:00:00.000Z`, endedAt: null, model: 'm', rawPath: null },
    turns: [{ role: 'user', text, at: null }, { role: 'assistant', text: 'ok', at: null }],
    events: [{ at: null, event: { type: 'file_read', path: 'a.ts' } }],
  };
}

describe('the history index', () => {
  let dir: string;
  let index: HistoryIndex;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'index-'));
    index = new HistoryIndex(path.join(dir, 'index.sqlite'));
  });
  afterEach(() => {
    index.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps a conversation with its turns and events, once, replacing them on a second insert', () => {
    index.upsertConversation(record('a', 'first words'));
    index.upsertConversation({ ...record('a', 'second words'), events: [] });
    expect(index.listConversations().total).toBe(1);
    expect(index.turns('claude-code:a').map((t) => t.text)).toEqual(['second words', 'ok']);
    expect(index.events('claude-code:a')).toEqual([]);
    expect(index.conversation('claude-code:a')?.turns).toBe(2);
  });

  it('lists by folder and vendor, newest first, in pages', () => {
    index.upsertConversation(record('a', 'x'));
    index.upsertConversation(record('bb', 'x'));
    index.upsertConversation(record('ccc', 'x', 'f2'));
    index.upsertConversation(record('dddd', 'x', 'f2', 'codex'));
    expect(index.listConversations({ folderId: 'f1' }).items.map((c) => c.vendorId)).toEqual(['bb', 'a']);
    expect(index.listConversations({ vendor: 'codex' }).items.map((c) => c.vendorId)).toEqual(['dddd']);
    const page = index.listConversations({ limit: 2, offset: 1 });
    expect(page.total).toBe(4);
    expect(page.items).toHaveLength(2);
    expect(index.countsByFolder()).toEqual({ f1: 2, f2: 2 });
    expect(index.countsByVendor()).toEqual({ 'claude-code': 3, codex: 1 });
  });

  it('finds words in turns and titles', () => {
    index.upsertConversation(record('a', 'the flaky retrieval test waits on the wrong port'));
    index.upsertConversation(record('b', 'add a readme section'));
    expect(index.listConversations({ query: 'flaky port' }).items.map((c) => c.vendorId)).toEqual(['a']);
    expect(index.listConversations({ query: 'Title b' }).items.map((c) => c.vendorId)).toEqual(['b']);
    expect(index.listConversations({ query: 'retriev' }).total).toBe(1);
    expect(index.listConversations({ query: '"unbalanced' }).total).toBe(0);
    expect(ftsQuery(' flaky  "port" ')).toBe('"flaky"* "port"*');
  });

  it('remembers which files it took in, by size and time, with their copies', () => {
    expect(index.hasFile('claude-code', '/a.jsonl', 10, 1000)).toBe(false);
    index.recordFile({ vendor: 'claude-code', sourcePath: '/a.jsonl', size: 10, mtimeMs: 1000.7, sha256: 'abc', copiedTo: '/copy/a.jsonl', conversationId: 'claude-code:a', kind: 'conversations' });
    expect(index.hasFile('claude-code', '/a.jsonl', 10, 1000.2)).toBe(true);
    expect(index.hasFile('claude-code', '/a.jsonl', 11, 1000)).toBe(false);
    expect(index.fileState('claude-code', '/a.jsonl')?.sha256).toBe('abc');
    index.recordFile({ vendor: 'claude-code', sourcePath: '/n.md', size: 1, mtimeMs: 1, sha256: null, copiedTo: '/copy/n.md', conversationId: null, kind: 'notes' });
    index.upsertConversation(record('a', 'x'));
    expect(index.countsOf('claude-code')).toEqual({ conversations: 1, notes: 1, instructions: 0, skills: 0, mcpServers: 0 });
  });

  it("deletes a vendor's rows and gives back its copies, leaving other vendors alone", () => {
    index.upsertConversation(record('a', 'x'));
    index.upsertConversation(record('b', 'x', 'f1', 'codex'));
    index.recordFile({ vendor: 'claude-code', sourcePath: '/a.jsonl', size: 1, mtimeMs: 1, sha256: null, copiedTo: '/copy/a.jsonl', conversationId: 'claude-code:a', kind: 'conversations' });
    expect(index.deleteVendor('claude-code')).toEqual(['/copy/a.jsonl']);
    expect(index.listConversations().items.map((c) => c.id)).toEqual(['codex:b']);
    expect(index.turns('claude-code:a')).toEqual([]);
    expect(index.listConversations({ query: 'x' }).items.map((c) => c.id)).toEqual(['codex:b']);
  });
});
