import { excerpt, searchHandlers } from '../../../src/facade/handlers/search';
import type { Handler } from '../../../src/facade/types';
import { ChunkIndex } from '../../../src/search/chunks';
import { fakeModel } from '../../../src/search/embedding/fakeModel';
import { BUILD_WORKSPACE, SearchService } from '../../../src/search/searchService';
import { AgentDataStore } from '../../../src/agent-data/store';
import { call, expectShape, proxyShape, tempStore } from './fakeRequest';

describe('the search handler', () => {
  let t: ReturnType<typeof tempStore>;
  let index: ChunkIndex;
  let agentData: AgentDataStore;
  let service: SearchService;
  let h: Record<string, Handler>;

  beforeEach(() => {
    t = tempStore();
    agentData = new AgentDataStore(t.file.replace(/index\.sqlite$/, ''));
    index = new ChunkIndex(t.file);
    service = new SearchService({ index, agentData, buildStore: t.store, models: { builtin: [fakeModel(16)] }, spawn: () => { throw new Error('no worker'); }, log: jest.fn() });
    h = searchHandlers(t.store, service);
  });
  afterEach(async () => {
    await service.stop();
    index.close();
    agentData.close();
    t.cleanup();
  });

  async function seeded() {
    const a = t.store.createConversation('local', { title: 'Rename the table' });
    t.store.appendMessage('local', { conversationId: a.id, role: 'user', content: 'please rename the sqlite table users to accounts' });
    t.store.appendMessage('local', { conversationId: a.id, role: 'assistant', content: 'renamed the sqlite table and its index', aiVendor: 'claude-code' });
    const b = t.store.createConversation('local', { title: null });
    t.store.appendMessage('local', { conversationId: b.id, role: 'user', content: 'bake sourdough bread with a long cold proof' });
    const theirs = t.store.createConversation('cust_1', { title: 'Their sqlite' });
    t.store.appendMessage('cust_1', { conversationId: theirs.id, role: 'user', content: 'sqlite in another account' });
    await service.indexNow();
    return { a, b, theirs };
  }

  it('answers the proxy\'s SearchResponse: one row per conversation of the partition, best first, with the plain excerpt and a count', async () => {
    const { a, b } = await seeded();
    const response = await call(h['search.unified'], { path: '/v1/search', query: { q: 'sqlite table', space: 'build' } });
    expect(response.status).toBe(200);
    expectShape(response.body, proxyShape('searchResults'));
    const { results } = response.body as { results: { key: string; title: string | null; snippet: string; matchedChunks: number; match: string; score: number | null; createdAt: string | null; type: string }[] };
    expect(results[0]).toMatchObject({ type: 'conversation', key: a.id, title: 'Rename the table', matchedChunks: 2, match: 'semantic' });
    expect(results[0].snippet).toContain('sqlite table');
    expect(results[0].snippet).not.toContain('[');
    expect(results[0].score).toBeGreaterThan(0);
    expect(results[0].createdAt).toMatch(/^2026-/);
    expect(results.map((r) => r.key)).toEqual([a.id, b.id]);
    expect(results[1].title).toBeNull();
    expect(results.some((r) => r.title === 'Their sqlite')).toBe(false);
  });

  it('keeps to the limit, the proxy\'s default and cap, and finds nothing when the types leave conversations out', async () => {
    const { a } = await seeded();
    const one = (await call(h['search.unified'], { path: '/v1/search', query: { q: 'sqlite', limit: '1' } })).body as { results: { key: string }[] };
    expect(one.results.map((r) => r.key)).toEqual([a.id]);
    expect(((await call(h['search.unified'], { path: '/v1/search', query: { q: 'sqlite', limit: 'lots' } })).body as { results: unknown[] }).results.length).toBe(2);
    expect(((await call(h['search.unified'], { path: '/v1/search', query: { q: 'sqlite', limit: '900' } })).body as { results: unknown[] }).results.length).toBe(2);
    expect((await call(h['search.unified'], { path: '/v1/search', query: { q: 'sqlite', types: 'memory' } })).body).toEqual({ results: [] });
    expect(((await call(h['search.unified'], { path: '/v1/search', query: { q: 'sqlite', types: 'memory, Conversation' } })).body as { results: unknown[] }).results.length).toBe(2);
  });

  it('refuses a missing query as the proxy does, hides a deleted conversation, and answers another partition its own', async () => {
    const { a, theirs } = await seeded();
    const missing = await call(h['search.unified'], { path: '/v1/search', query: { space: 'build' } });
    expect(missing.status).toBe(400);
    expectShape(missing.body, proxyShape('error'));
    expect(missing.body).toMatchObject({ code: 'MISSING_PARAMETER', params: { name: 'q' } });
    expect((await call(h['search.unified'], { path: '/v1/search', query: { q: '   ' } })).status).toBe(400);
    t.store.deleteConversation('local', a.id);
    const after = (await call(h['search.unified'], { path: '/v1/search', query: { q: 'sqlite' } })).body as { results: { key: string }[] };
    expect(after.results.map((r) => r.key)).not.toContain(a.id);
    const other = (await call(h['search.unified'], { path: '/v1/search', query: { q: 'sqlite' }, partition: 'cust_1' })).body as { results: { key: string; title: string }[] };
    expect(other.results.map((r) => r.key)).toEqual([theirs.id]);
  });

  it('says keyword while the model has no vectors for the partition\'s messages', async () => {
    service.start();
    const a = t.store.createConversation('local', { title: 'A' });
    t.store.appendMessage('local', { conversationId: a.id, role: 'user', content: 'a quokka question' });
    expect(index.keywordSearch('quokka', { kind: 'message' }).map((hit) => hit.workspaceId)).toEqual([BUILD_WORKSPACE]);
    const fresh = (await call(h['search.unified'], { path: '/v1/search', query: { q: 'quokka' } })).body as { results: { match: string }[] };
    expect(fresh.results).toEqual([expect.objectContaining({ match: 'keyword' })]);
  });

  it('cuts an excerpt around the first query word, plain, with ellipses where it was cut', () => {
    const text = `${'before '.repeat(40)}the sqlite table lives here ${'after '.repeat(40)}`;
    const cut = excerpt(text, 'table sqlite');
    expect(cut.startsWith('…')).toBe(true);
    expect(cut.endsWith('…')).toBe(true);
    expect(cut).toContain('sqlite table');
    expect(cut.length).toBeLessThanOrEqual(164);
    expect(excerpt('short text', 'nothing')).toBe('short text');
    expect(excerpt('x'.repeat(300), 'nothing')).toBe(`${'x'.repeat(160)}…`);
    expect(excerpt('a  b\n\nc', 'c')).toBe('a b c');
  });
});
