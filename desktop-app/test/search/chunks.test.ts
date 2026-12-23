import fs from 'fs';
import os from 'os';
import path from 'path';
import { ChunkIndex, dateTokens, metaTokens, snippetAround, trigramQuery, wordsQuery } from '../../src/search/chunks';

const conversation = { sourceId: 'claude-code:c1', accountId: null, workspaceId: 'ws1', vendor: 'claude-code', createdAt: '2026-12-01T10:00:00.000Z' };

describe('the chunk index', () => {
  let dir: string;
  let index: ChunkIndex;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chunks-'));
    index = new ChunkIndex(path.join(dir, 'index.sqlite'));
  });
  afterEach(() => {
    index.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('indexes turns, messages and notes as chunks with their source and ref', () => {
    expect(index.indexTurn(conversation, { seq: 1, text: 'Please fix the failing jest test in historyIndex.ts', at: '2026-12-01T10:01:00.000Z' })).toEqual({ chunks: 1, skipped: false });
    expect(index.indexMessage({ ...conversation, sourceId: 'build:conv-9', accountId: 'acct-1', vendor: 'unbiase' }, { id: 'm1', text: 'A Build message about sqlite' })).toEqual({ chunks: 1, skipped: false });
    expect(index.indexNote({ sourceId: 'global/memory/MEMORY.md', accountId: null, workspaceId: 'global', vendor: 'unbiase', createdAt: '2026-12-02T00:00:00.000Z' }, { text: '# Memory\n\nAlways run the tests.' })).toEqual({ chunks: 1, skipped: false });
    expect(index.count()).toBe(3);
    expect(index.count({ kind: 'note' })).toBe(1);
    const [turn] = index.keywordSearch('historyIndex');
    expect(turn).toMatchObject({ kind: 'turn', sourceId: 'claude-code:c1', sourceRef: '1', workspaceId: 'ws1', vendor: 'claude-code', accountId: null, createdAt: '2026-12-01T10:01:00.000Z', matchedBy: 'words' });
    expect(turn.snippet).toContain('[historyIndex]');
    expect(index.chunk(turn.chunkId)?.text).toBe('Please fix the failing jest test in historyIndex.ts');
  });

  it('finds exact words, prefixes, and all the words together, ranked by bm25', () => {
    index.indexTurn(conversation, { seq: 1, text: 'The sqlite index holds conversations and turns.' });
    index.indexTurn(conversation, { seq: 2, text: 'Turns are what the person and the agent said; sqlite sqlite sqlite.' });
    index.indexTurn(conversation, { seq: 3, text: 'Nothing about databases here.' });
    expect(index.keywordSearch('sqlite').map((h) => h.sourceRef)).toEqual(['2', '1']);
    expect(index.keywordSearch('conver').map((h) => h.sourceRef)).toEqual(['1']);
    expect(index.keywordSearch('sqlite turns').map((h) => h.sourceRef).sort()).toEqual(['1', '2']);
    expect(index.keywordSearch('sqlite databases')).toEqual([]);
    expect(index.keywordSearch('')).toEqual([]);
  });

  it('finds part of an identifier through the trigram index when the words miss', () => {
    index.indexTurn(conversation, { seq: 1, text: 'The hook useVersionedDraft keeps the draft; see src/agent-data/historyIndex.ts.' });
    index.indexTurn(conversation, { seq: 2, text: 'A plain sentence with the word versioned in it.' });
    const hits = index.keywordSearch('VersionedDraft');
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ sourceRef: '1', matchedBy: 'trigram' });
    expect(hits[0].snippet).toContain('[VersionedDraft]');
    expect(index.keywordSearch('useVersionedDraft')[0].matchedBy).toBe('words');
    expect(index.keywordSearch('historyIndex.ts').map((h) => h.sourceRef)).toEqual(['1']);
    expect(index.keywordSearch('ab')).toEqual([]);
  });

  it('filters by account, workspace, vendor, kind and date in the query', () => {
    index.indexTurn(conversation, { seq: 1, text: 'alpha shared word', at: '2026-12-01T10:00:00.000Z' });
    index.indexTurn({ ...conversation, sourceId: 'codex:c2', workspaceId: 'ws2', vendor: 'codex' }, { seq: 1, text: 'alpha shared word', at: '2026-12-05T10:00:00.000Z' });
    index.indexMessage({ sourceId: 'build:c3', accountId: 'acct-1', workspaceId: 'ws1', vendor: 'unbiase', createdAt: null }, { id: 'm1', text: 'alpha shared word', at: '2026-12-10T10:00:00.000Z' });
    const ids = (filters: Parameters<ChunkIndex['keywordSearch']>[1]) => index.keywordSearch('alpha', filters).map((h) => h.sourceId).sort();
    expect(ids({})).toEqual(['build:c3', 'claude-code:c1', 'codex:c2']);
    expect(ids({ accountId: null })).toEqual(['claude-code:c1', 'codex:c2']);
    expect(ids({ accountId: 'acct-1' })).toEqual(['build:c3']);
    expect(ids({ workspaceId: 'ws1' })).toEqual(['build:c3', 'claude-code:c1']);
    expect(ids({ vendor: 'codex' })).toEqual(['codex:c2']);
    expect(ids({ kind: 'message' })).toEqual(['build:c3']);
    expect(ids({ from: '2026-12-02T00:00:00.000Z', to: '2026-12-06T00:00:00.000Z' })).toEqual(['codex:c2']);
    expect(index.count({ vendor: 'claude-code' })).toBe(1);
  });

  it('skips a source indexed with the same text, replaces one that changed, and takes a source out', () => {
    expect(index.indexTurn(conversation, { seq: 1, text: 'first version' })).toEqual({ chunks: 1, skipped: false });
    expect(index.indexTurn(conversation, { seq: 1, text: 'first version' })).toEqual({ chunks: 0, skipped: true });
    expect(index.indexTurn(conversation, { seq: 1, text: 'second version' })).toEqual({ chunks: 1, skipped: false });
    expect(index.keywordSearch('first')).toEqual([]);
    expect(index.keywordSearch('second')).toHaveLength(1);
    index.indexTurn(conversation, { seq: 2, text: 'another turn' });
    expect(index.indexedRefs('turn', conversation.sourceId).size).toBe(2);
    index.removeRefs('turn', conversation.sourceId, ['2']);
    expect(index.count()).toBe(1);
    expect(index.removeSource('turn', conversation.sourceId)).toBe(1);
    expect(index.count()).toBe(0);
    expect(index.keywordSearch('second')).toEqual([]);
    expect(index.sourceIds('turn')).toEqual([]);
  });

  it('skips a note by size and mtime without its text, and by hash with it', () => {
    const note = { sourceId: 'workspaces/ws1/memory/notes.md', accountId: null, workspaceId: 'ws1', vendor: 'claude-code', createdAt: null };
    index.indexNote(note, { text: 'Remember the port.', size: 18, mtimeMs: 1000.7 });
    expect(index.hasNote(note.sourceId, 18, 1000.2)).toBe(true);
    expect(index.hasNote(note.sourceId, 19, 1000.2)).toBe(false);
    expect(index.indexNote(note, { text: 'Remember the port.', size: 18, mtimeMs: 2000 })).toEqual({ chunks: 0, skipped: true });
    expect(index.indexNote(note, { text: 'Remember the other port.', size: 24, mtimeMs: 2000 })).toEqual({ chunks: 1, skipped: false });
    expect(index.count({ kind: 'note' })).toBe(1);
  });

  it('keeps settings', () => {
    expect(index.setting('activeModel')).toBeNull();
    index.setSetting('activeModel', 'm1');
    expect(index.setting('activeModel')).toBe('m1');
    index.setSetting('activeModel', null);
    expect(index.setting('activeModel')).toBeNull();
  });

  it('builds the queries and the fallback snippet', () => {
    expect(wordsQuery('fix "the" test*')).toBe('text : ("fix" "the" "test"*)');
    expect(wordsQuery('  ')).toBe('');
    expect(trigramQuery('a useVersionedDraft is ok')).toBe('idents : ("useVersionedDraft")');
    expect(trigramQuery('ab')).toBe('');
    expect(snippetAround('x'.repeat(300) + ' the Needle sits here ' + 'y'.repeat(300), 'needle')).toMatch(/^….*\[Needle\].*…$/);
    expect(snippetAround('short text', 'missing')).toBe('short text');
  });

  it('makes filter tokens for a chunk and month-or-day tokens for a date range', () => {
    expect(metaTokens({ kind: 'turn', sourceId: 'x', accountId: null, workspaceId: 'ws-1', vendor: 'claude-code', createdAt: '2026-12-05T10:00:00.000Z' }))
      .toEqual(['ws_ws_1', 'vendor_claude_code', 'kind_turn', 'acct_none', 'm_2026_12', 'd_2026_12_05']);
    expect(metaTokens({ kind: 'note', sourceId: 'x', accountId: 'a.b', workspaceId: 'g', vendor: 'v', createdAt: null }).slice(3)).toEqual(['acct_a_b', 'm_none', 'd_none']);
    expect(dateTokens('2026-01-30', '2026-03-02')).toEqual(['d_2026_01_30', 'd_2026_01_31', 'm_2026_02', 'd_2026_03_01', 'd_2026_03_02']);
    expect(dateTokens('2026-02-01', '2026-02-28')).toEqual(['m_2026_02']);
    expect(dateTokens('2026-05-05', '2026-05-04')).toEqual([]);
  });

  it('filters by a date range with one side open, and finds nothing in a range with no chunks', () => {
    index.indexTurn(conversation, { seq: 1, text: 'alpha', at: '2026-12-01T10:00:00.000Z' });
    index.indexTurn(conversation, { seq: 2, text: 'alpha', at: '2026-12-20T10:00:00.000Z' });
    index.indexTurn({ ...conversation, createdAt: null }, { seq: 3, text: 'alpha', at: null });
    expect(index.keywordSearch('alpha', { from: '2026-12-10T00:00:00.000Z' }).map((h) => h.sourceRef)).toEqual(['2']);
    expect(index.keywordSearch('alpha', { to: '2026-12-10T00:00:00.000Z' }).map((h) => h.sourceRef)).toEqual(['1']);
    expect(index.keywordSearch('alpha', { from: '2026-12-01T11:00:00.000Z', to: '2026-12-01T12:00:00.000Z' })).toEqual([]);
    expect(index.keywordSearch('alpha', { from: '2027-01-01T00:00:00.000Z' })).toEqual([]);
    expect(index.keywordSearch('alpha').map((h) => h.sourceRef)).toEqual(['1', '2', '3']);
  });

  it('answers many keyword queries fast at scale', () => {
    const words = ['index', 'sqlite', 'turn', 'event', 'runner', 'agent', 'folder', 'import', 'vendor', 'claude', 'codex', 'note', 'memory', 'skill', 'draft', 'window', 'bridge', 'facade'];
    const texts: string[] = [];
    for (let i = 0; i < 2000; i++) texts.push(Array.from({ length: 40 }, (_, j) => words[(i * 7 + j * 3) % words.length] + (j % 9 === 0 ? `_${i % 50}` : '')).join(' '));
    texts.forEach((text, i) => index.indexTurn({ ...conversation, sourceId: `c${i % 100}` }, { seq: i, text }));
    const started = performance.now();
    for (let i = 0; i < 50; i++) index.keywordSearch(`${words[i % words.length]} ${words[(i + 5) % words.length]}`, {}, 20);
    expect((performance.now() - started) / 50).toBeLessThan(100);
  });
});
