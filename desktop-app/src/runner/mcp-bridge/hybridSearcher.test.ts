import fs from 'fs';
import os from 'os';
import path from 'path';
import { AgentDataStore } from '../../agent-data/store';
import { ChunkIndex } from '../../search/chunks';
import { fakeModel } from '../../search/embedding/fakeModel';
import { SearchService } from '../../search/searchService';
import { hybridSearcher } from './hybridSearcher';
import { keywordSearcher, noteRef, turnRef } from './keywordSearcher';
import { recallScope } from './recall';

const DECOY = 'sk-other-folder-9f8e7d';

describe('the recall tools over the search service (UA-477)', () => {
  let root: string;
  let store: AgentDataStore;
  let index: ChunkIndex;
  let service: SearchService;
  let mineId: string;
  let strangerId: string;

  const conversation = (id: string, folderId: string, title: string, turns: string[]) =>
    store.index.upsertConversation({
      conversation: { id, vendor: 'claude-code', vendorId: id.split(':')[1], folderId, title, startedAt: '2026-10-02T09:00:00.000Z', endedAt: '2026-10-02T09:30:00.000Z', model: null, rawPath: null },
      turns: turns.map((text, i) => ({ role: i % 2 ? 'assistant' : 'user', text, at: `2026-10-02T09:0${i}:00.000Z` })),
      events: [],
    });
  const note = (dir: string, name: string, body: string) =>
    store.writeNote(dir, `---\nname: ${name}\n---\n\n${body}\n`, { vendor: 'claude-code', path: `/p/${name}.md` }, { fileName: `${name}.md` });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'hybrid-recall-'));
    store = new AgentDataStore(path.join(root, 'agent-data'));
    index = new ChunkIndex(store.paths.indexFile);
    const record = store.workspace(fs.mkdtempSync(path.join(root, 'mine-')), 'mine');
    const stranger = store.workspace(fs.mkdtempSync(path.join(root, 'other-')), 'other');
    mineId = record.id;
    strangerId = stranger.id;
    conversation('claude-code:c1', mineId, 'Fix the versioned draft', ['The useVersionedDraft hook loses edits when the tab sleeps.', 'The fix keeps the draft in sessionStorage.']);
    conversation('claude-code:c3', strangerId, 'The other folder', [`The other folder's token is ${DECOY} and useVersionedDraft is mentioned here too.`, 'Noted.']);
    note(store.notesDir(record, 'memory'), 'dev-ports', 'The web app runs on :3500; the admin panel on :4000.');
    note(store.notesDir(store.global, 'memory'), 'style', 'Prefer unittest over pytest.');
    note(store.notesDir(stranger, 'memory'), 'other-secret', `The other folder's key is ${DECOY}; keep :3500 free.`);
    service = new SearchService({ index, agentData: store, models: { builtin: [fakeModel(32)] }, spawn: () => { throw new Error('no worker'); }, log: () => undefined });
  });
  afterEach(async () => {
    await service.stop();
    index.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('answers by words alone until the model is up, then fuses the vectors in, within the scope either way', async () => {
    const scope = { workspaceIds: recallScope(mineId) };
    const searcher = hybridSearcher(store, index, service);
    await (async () => {
      // The chunks are in, the model not yet loaded: the keyword searcher's answer.
      const { indexAgentData } = await import('../../search/indexer');
      await indexAgentData(store, index);
    })();
    expect(service.modelReady).toBe(false);
    const byWords = await searcher.search('useVersionedDraft', scope, 5);
    expect(byWords).toEqual(await keywordSearcher(store, index).search('useVersionedDraft', scope, 5));
    expect(byWords.map((h) => h.ref)).toEqual([turnRef('claude-code:c1', 1)]);

    await service.indexNow();
    expect(service.modelReady).toBe(true);
    const fused = await searcher.search('useVersionedDraft', scope, 5);
    expect(fused.map((h) => h.ref)).toContain(turnRef('claude-code:c1', 1));
    expect(fused.every((h) => !h.snippet.includes(DECOY) && !h.source.includes('other'))).toBe(true);
    for (const query of [DECOY, 'other folder', 'token']) {
      const hits = await searcher.search(query, scope, 10);
      expect(hits.every((h) => !h.snippet.includes(DECOY) && !h.source.includes('other'))).toBe(true);
    }
    const notes = await searcher.search('ports 3500 unittest', { ...scope, kind: 'note' }, 10);
    expect(notes.length).toBeGreaterThan(0);
    expect(notes.every((h) => h.kind === 'note')).toBe(true);
    expect(notes.map((h) => h.ref)).toEqual(expect.arrayContaining([noteRef(`workspaces/${mineId}/memory/dev-ports.md`), noteRef('global/memory/style.md')]));
    expect((await searcher.search('useVersionedDraft', { ...scope, kind: 'conversation' }, 10)).every((h) => h.kind === 'conversation')).toBe(true);
    expect(await searcher.search('useVersionedDraft', scope, 1)).toHaveLength(1);
  });

  it('reads a hit by its ref through the same readers, and nothing outside the scope', async () => {
    await service.indexNow();
    const scope = { workspaceIds: recallScope(mineId) };
    const searcher = hybridSearcher(store, index, service);
    const turn = (await searcher.read(turnRef('claude-code:c1', 1), 0, scope))!;
    expect(turn.text).toContain('useVersionedDraft');
    expect(turn.source).toBe('Fix the versioned draft (Claude Code, 2026-10-02)');
    const read = (await searcher.read(noteRef(`workspaces/${mineId}/memory/dev-ports.md`), 0, scope))!;
    expect(read).toMatchObject({ source: 'dev-ports (memory note)', offset: 0 });
    expect(await searcher.read(turnRef('claude-code:c3', 1), 0, scope)).toBeNull();
    expect(await searcher.read(noteRef(`workspaces/${strangerId}/memory/other-secret.md`), 0, scope)).toBeNull();
    expect(await searcher.read(noteRef('../store.json'), 0, scope)).toBeNull();
  });
});
