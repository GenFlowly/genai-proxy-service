import { Chunk, ChunkIndex } from '../../src/search/chunks';
import { fakeModel } from '../../src/search/embedding/fakeModel';
import { dot, fromHalf, halfBlobToVector, normalize, toHalf, vectorToHalfBlob } from '../../src/search/embedding/types';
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

describe('binary16 vectors', () => {
  it('round-trips the values a unit vector holds within a thousandth, and the specials exactly', () => {
    for (const value of [0, 1, -1, 0.5, -0.25, 0.1, 0.333, 1e-3, -7.8e-4, 6.1e-5, 3e-8, 65504]) {
      expect(Math.abs(fromHalf(toHalf(value)) - value)).toBeLessThanOrEqual(Math.max(Math.abs(value) * 1e-3, 1e-7));
    }
    expect(fromHalf(toHalf(1e-9))).toBe(0);
    expect(Object.is(fromHalf(toHalf(-0)), -0)).toBe(true);
    expect(fromHalf(toHalf(1e6))).toBe(Infinity);
    expect(fromHalf(toHalf(-1e6))).toBe(-Infinity);
    expect(fromHalf(toHalf(NaN))).toBeNaN();
    expect(toHalf(1)).toBe(0x3c00);
    expect(toHalf(-2)).toBe(0xc000);
  });

  it('packs a vector into half the bytes and unpacks it into a matrix row', () => {
    const vector = normalize(Float32Array.from({ length: 16 }, (_, i) => Math.sin(i + 1)));
    const blob = vectorToHalfBlob(vector);
    expect(blob.byteLength).toBe(32);
    const back = halfBlobToVector(blob);
    expect(dot(back, vector)).toBeCloseTo(1, 3);
    const matrix = new Float32Array(48);
    expect(halfBlobToVector(blob, matrix, 16)).toBe(matrix);
    expect(Array.from(matrix.subarray(16, 32))).toEqual(Array.from(back));
    expect(Array.from(matrix.subarray(0, 16)).every((x) => x === 0)).toBe(true);
    const odd = new Uint8Array(blob.byteLength + 1);
    odd.set(blob, 1);
    expect(Array.from(halfBlobToVector(odd.subarray(1)))).toEqual(Array.from(back));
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

  it('keeps the loaded matrix current: a put appends its row, a deleted chunk is skipped, and invalidate reads the table again', async () => {
    const model = fakeModel(16);
    const vectors = new VectorStore(index, model.id, model.dims);
    index.indexTurn(source, { seq: 1, text: 'alpha beta' });
    index.indexTurn(source, { seq: 2, text: 'alpha gamma' });
    await vectors.fill(model);
    const [query] = await model.embed(['alpha']);
    expect(vectors.search(query)).toHaveLength(2);
    expect(vectors.loadedRows()).toEqual({ rows: 2, bytes: 2 * 16 * 4 });
    for (let i = 3; i < 200; i++) index.indexTurn(source, { seq: i, text: `alpha ${i}` });
    await vectors.fill(model, { batch: 50 });
    expect(vectors.search(query, {}, 500)).toHaveLength(199);
    expect(vectors.loadedRows().rows).toBe(199);
    index.removeRefs('turn', source.sourceId, ['1']);
    expect(vectors.search(query, {}, 500).map((h) => h.chunkId)).not.toContain(1);
    expect(vectors.search(query, {}, 500)).toHaveLength(198);
    expect(vectors.loadedRows().rows).toBe(199);
    index.removeSource('turn', source.sourceId);
    expect(vectors.search(query, {}, 500)).toEqual([]);
    index.indexTurn(source, { seq: 1, text: 'alpha again' });
    const [vector] = await model.embed(['alpha again']);
    vectors.put(index.keywordSearch('again')[0].chunkId, vector);
    expect(vectors.search(query, {}, 500)).toHaveLength(1);
    vectors.invalidate();
    expect(vectors.search(query, {}, 500)).toHaveLength(1);
    vectors.drop();
    expect(index.db.prepare("select name from sqlite_master where name = ?").get(vectorsTable(model.id))).toBeUndefined();
  });

  it('scans a filtered set the way a naive filter-then-score would, and lists the missing newest first when asked', async () => {
    const model = fakeModel(24);
    const vectors = new VectorStore(index, model.id, model.dims);
    const words = ['index', 'sqlite', 'turn', 'event', 'runner', 'agent', 'folder', 'import'];
    for (let i = 0; i < 60; i++) {
      const text = `${words[i % 8]} ${words[(i * 3) % 8]} ${words[(i * 5) % 8]} item${i}`;
      const vendor = i % 3 === 0 ? 'codex' : 'claude-code';
      index.indexTurn({ ...source, sourceId: `${vendor}:c${i % 7}`, vendor, workspaceId: `ws${i % 4}` }, { seq: i, text, at: `2026-${String(1 + (i % 12)).padStart(2, '0')}-10T00:00:00.000Z` });
    }
    expect(vectors.missing(5, { newestFirst: true }).map((c) => c.createdAt?.slice(5, 7))).toEqual(['12', '12', '12', '12', '12']);
    expect(vectors.missing(3).map((c) => c.id)).toEqual([1, 2, 3]);
    expect(vectors.missingCount()).toBe(60);
    expect(vectors.missingCount({ vendor: 'codex' })).toBe(20);
    await vectors.fill(model, { newestFirst: true });
    expect(vectors.missingCount()).toBe(0);
    const [query] = await model.embed(['sqlite index']);
    const all = index.chunks(Array.from({ length: 60 }, (_, i) => i + 1));
    const expected = async (filter: (c: Chunk) => boolean, limit: number) => {
      const scored = await Promise.all(all.filter(filter).map(async (c) => ({ chunkId: c.id, score: dot(query, (await model.embed([c.text]))[0]) })));
      return scored.sort((a, b) => b.score - a.score || a.chunkId - b.chunkId).slice(0, limit).map((h) => h.chunkId);
    };
    const near = (hits: { chunkId: number; score: number }[]) => hits.map((h) => h.chunkId);
    expect(near(vectors.search(query, { vendor: 'codex', workspaceId: 'ws0' }, 5))).toEqual(await expected((c) => c.vendor === 'codex' && c.workspaceId === 'ws0', 5));
    expect(near(vectors.search(query, { from: '2026-06-01T00:00:00.000Z', to: '2026-08-31T23:59:59.000Z' }, 7))).toEqual(await expected((c) => c.createdAt! >= '2026-06' && c.createdAt! < '2026-09', 7));
    expect(near(vectors.search(query, {}, 10))).toEqual(await expected(() => true, 10));
    expect(vectors.search(query, { vendor: 'nobody' }, 10)).toEqual([]);
    vectors.close();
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
