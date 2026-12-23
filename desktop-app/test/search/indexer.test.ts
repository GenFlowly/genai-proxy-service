import fs from 'fs';
import os from 'os';
import path from 'path';
import type { ConversationRecord } from '../../src/agent-data/model';
import { AgentDataStore } from '../../src/agent-data/store';
import { ChunkIndex } from '../../src/search/chunks';
import { indexAgentData, noteSourceId } from '../../src/search/indexer';

function record(id: string, folderId: string, texts: string[], vendor: ConversationRecord['conversation']['vendor'] = 'claude-code'): ConversationRecord {
  return {
    conversation: { id: `${vendor}:${id}`, vendor, vendorId: id, folderId, title: texts[0], startedAt: '2026-12-01T10:00:00.000Z', endedAt: null, model: null, rawPath: null },
    turns: texts.map((text, i) => ({ role: i % 2 ? 'assistant' : 'user', text, at: `2026-12-01T10:0${i}:00.000Z` })),
    events: [],
  };
}

describe('indexing the agent data folder', () => {
  let root: string;
  let store: AgentDataStore;
  let index: ChunkIndex;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'indexer-'));
    store = new AgentDataStore(path.join(root, 'agent-data'));
    index = new ChunkIndex(store.paths.indexFile);
  });
  afterEach(() => {
    index.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('indexes every conversation turn and every note, then skips them all the second time', async () => {
    const workspace = store.workspace(path.join(root, 'project'), 'project');
    store.index.upsertConversation(record('c1', workspace.id, ['Fix the sqlite index', 'Done: the index is fixed']));
    store.index.upsertConversation(record('c2', 'other', ['Write a note about codex'], 'codex'));
    store.writeNote(store.notesDir(workspace, 'memory'), '# Memory\n\nThe port is 3500.', { vendor: 'claude-code', path: '/home/x/MEMORY.md' }, { fileName: 'MEMORY.md' });
    store.writeNote(store.notesDir(store.global, 'instructions'), 'Always run the tests.', { vendor: 'unbiase', path: 'run' }, { fileName: 'CLAUDE.md' });
    const progress: string[] = [];
    const first = await indexAgentData(store, index, { progress: (p) => progress.push(p.phase), now: () => new Date('2026-12-21T00:00:00.000Z') });
    expect(first).toEqual({ conversations: 2, turns: 3, notes: 2, chunks: 5, skipped: 0, removed: 0, cancelled: false });
    expect(new Set(progress)).toEqual(new Set(['indexing conversations', 'indexing notes']));
    expect(index.keywordSearch('sqlite').map((h) => [h.sourceId, h.sourceRef, h.workspaceId, h.vendor, h.accountId])).toEqual([['claude-code:c1', '1', workspace.id, 'claude-code', null]]);
    expect(index.keywordSearch('port').map((h) => [h.kind, h.sourceId, h.workspaceId, h.vendor])).toEqual([['note', `workspaces/${workspace.id}/memory/MEMORY.md`, workspace.id, 'claude-code']]);
    expect(index.keywordSearch('tests').map((h) => [h.sourceId, h.workspaceId, h.vendor])).toEqual([['global/instructions/CLAUDE.md', 'global', 'unbiase']]);
    expect(index.chunk(index.keywordSearch('port')[0].chunkId)?.text).not.toContain('source:');
    const second = await indexAgentData(store, index);
    expect(second).toEqual({ conversations: 0, turns: 0, notes: 0, chunks: 0, skipped: 5, removed: 0, cancelled: false });
  });

  it('indexes only the turns that changed or were added, and takes out what is gone', async () => {
    store.index.upsertConversation(record('c1', 'other', ['one', 'two', 'three']));
    await indexAgentData(store, index);
    store.index.upsertConversation(record('c1', 'other', ['one', 'two changed']));
    store.index.upsertConversation(record('c2', 'other', ['brand new']));
    const result = await indexAgentData(store, index);
    expect(result).toMatchObject({ conversations: 2, turns: 2, skipped: 1, removed: 1 });
    expect(index.keywordSearch('three')).toEqual([]);
    expect(index.keywordSearch('changed')).toHaveLength(1);
    store.index.deleteConversation('claude-code:c2');
    expect((await indexAgentData(store, index)).removed).toBe(1);
    expect(index.count()).toBe(2);
  });

  it('re-indexes a note that changed and forgets one that was deleted', async () => {
    const file = store.writeNote(store.notesDir(store.global, 'memory'), 'old text', { vendor: 'unbiase', path: 'x' }, { fileName: 'a.md' });
    await indexAgentData(store, index);
    expect(index.keywordSearch('old')).toHaveLength(1);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('old text', 'new text'));
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
    await indexAgentData(store, index);
    expect(index.keywordSearch('old')).toEqual([]);
    expect(index.keywordSearch('new')).toHaveLength(1);
    fs.rmSync(file);
    expect((await indexAgentData(store, index)).removed).toBe(1);
    expect(index.count()).toBe(0);
    expect(noteSourceId(store, path.join(store.paths.root, 'global', 'memory', 'a.md'))).toBe('global/memory/a.md');
  });

  it('stops when cancelled and says so', async () => {
    for (let i = 0; i < 5; i++) store.index.upsertConversation(record(`c${i}`, 'other', [`turn ${i}`]));
    let calls = 0;
    const result = await indexAgentData(store, index, { cancelled: () => ++calls > 2 });
    expect(result.cancelled).toBe(true);
    expect(result.conversations).toBe(2);
  });
});
