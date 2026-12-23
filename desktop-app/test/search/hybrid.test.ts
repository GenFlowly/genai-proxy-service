import { ChunkIndex } from '../../src/search/chunks';
import { fakeModel } from '../../src/search/embedding/fakeModel';
import { fuse, hybridSearch, reciprocalRankFusion, VectorStore, vectorsTable } from '../../src/search/hybrid';

const source = { sourceId: 'claude-code:c1', accountId: null, workspaceId: 'ws1', vendor: 'claude-code', createdAt: '2026-12-01T00:00:00.000Z' };

describe('reciprocal rank fusion', () => {
  it('sums 1 / (k + rank) over the lists, so an item in both comes first', () => {
    const fused = reciprocalRankFusion([[1, 2, 3], [3, 4]], 60);
    expect(fused.map((f) => f.id)).toEqual([3, 1, 2, 4]);
    expect(fused[0]).toEqual({ id: 3, score: 1 / 63 + 1 / 61, ranks: [3, 1] });
    expect(fused[1]).toEqual({ id: 1, score: 1 / 61, ranks: [1, null] });
    expect(fused[2]).toEqual({ id: 2, score: 1 / 62, ranks: [2, null] });
    expect(fused[3]).toEqual({ id: 4, score: 1 / 62, ranks: [null, 2] });
  });

  it('breaks ties by id and takes an empty list', () => {
    expect(reciprocalRankFusion([[2], [1]]).map((f) => f.id)).toEqual([1, 2]);
    expect(reciprocalRankFusion([[], []])).toEqual([]);
  });

  it('names a model\'s vectors table safely', () => {
    expect(vectorsTable('granite-embedding-small-english-r2')).toBe('vectors_granite_embedding_small_english_r2');
    expect(vectorsTable('a.b; drop')).toBe('vectors_a_b__drop');
  });
});

describe('the vector store and hybrid search', () => {
  let index: ChunkIndex;
  beforeEach(() => {
    index = new ChunkIndex(':memory:');
  });
  afterEach(() => index.close());

  it('fills vectors for the chunks that lack them and finds the nearest by cosine within filters', async () => {
    const model = fakeModel(32);
    index.indexTurn(source, { seq: 1, text: 'the sqlite index over the turns' });
    index.indexTurn(source, { seq: 2, text: 'bake sourdough bread at home' });
    index.indexTurn({ ...source, sourceId: 'codex:c2', vendor: 'codex' }, { seq: 1, text: 'sqlite turns index again' });
    index.indexMessage({ ...source, sourceId: 'build:c3', accountId: 'acct', vendor: 'unbiase' }, { id: 'm1', text: 'sqlite index in a build message' });
    const vectors = new VectorStore(index, model.id, model.dims);
    expect(vectors.missing().map((c) => c.sourceRef)).toEqual(['1', '2', '1', 'm1']);
    const progress: number[] = [];
    expect(await vectors.fill(model, { batch: 3, progress: (n) => progress.push(n) })).toBe(4);
    expect(progress).toEqual([3, 4]);
    expect(vectors.missing()).toEqual([]);
    expect(vectors.count()).toBe(4);
    expect(await vectors.fill(model)).toBe(0);
    const [query] = await model.embed(['sqlite index turns']);
    const ranked = (filters = {}) => vectors.search(query, filters, 10).map((h) => index.chunk(h.chunkId)!.sourceId);
    expect(ranked().slice(0, 3)).toEqual(expect.arrayContaining(['claude-code:c1', 'codex:c2', 'build:c3']));
    expect(ranked()[3]).toBe('claude-code:c1');
    expect(ranked({ accountId: null })).not.toContain('build:c3');
    expect(ranked({ accountId: 'acct' })).toEqual(['build:c3']);
    expect(ranked({ vendor: 'codex' })).toEqual(['codex:c2']);
    expect(vectors.search(query, {}, 1)).toHaveLength(1);
    expect(() => vectors.put(1, new Float32Array(3))).toThrow(/dimensional/);
  });

  it('drops a chunk\'s vector with the chunk and sees new vectors after a fill', async () => {
    const model = fakeModel(16);
    index.indexTurn(source, { seq: 1, text: 'alpha beta' });
    const vectors = new VectorStore(index, model.id, model.dims);
    await vectors.fill(model);
    const [query] = await model.embed(['alpha']);
    expect(vectors.search(query)).toHaveLength(1);
    index.indexTurn(source, { seq: 2, text: 'alpha gamma' });
    expect(vectors.search(query)).toHaveLength(1);
    await vectors.fill(model);
    expect(vectors.search(query)).toHaveLength(2);
    index.removeSource('turn', source.sourceId);
    await vectors.fill(model);
    expect(vectors.search(query)).toEqual([]);
  });

  it('fuses keyword and vector hits, keeping the keyword snippet and both ranks', async () => {
    const model = fakeModel(32);
    index.indexTurn(source, { seq: 1, text: 'useVersionedDraft keeps the draft in the editor' });
    index.indexTurn(source, { seq: 2, text: 'the editor keeps a draft of the versioned agent' });
    index.indexTurn(source, { seq: 3, text: 'a recipe for sourdough' });
    const vectors = new VectorStore(index, model.id, model.dims);
    await vectors.fill(model);
    const hits = await hybridSearch(index, vectors, model, 'editor draft', {}, 10);
    expect(hits.map((h) => h.chunk.sourceRef).slice(0, 2).sort()).toEqual(['1', '2']);
    expect(hits[0].keywordRank).not.toBeNull();
    expect(hits[0].vectorRank).not.toBeNull();
    expect(hits[0].snippet).toMatch(/\[draft\]|\[editor\]/i);
    const byVectorOnly = hits.find((h) => h.chunk.sourceRef === '3');
    expect(byVectorOnly?.keywordRank).toBeNull();
    expect(byVectorOnly?.snippet).toBeNull();
    expect(fuse(index, [], [], 5)).toEqual([]);
    expect(fuse(index, index.keywordSearch('sourdough'), [], 5).map((h) => h.chunk.sourceRef)).toEqual(['3']);
  });
});
