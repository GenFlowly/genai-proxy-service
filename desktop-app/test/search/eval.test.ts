import { ChunkIndex } from '../../src/search/chunks';
import { fakeModel } from '../../src/search/embedding/fakeModel';
import { buildGoldSet, exactTerms, GoldTurn, paraphrase, seededRandom } from '../../src/search/eval/goldSet';
import { recallAt, reciprocalRank, sourcesInOrder, summarize } from '../../src/search/eval/metrics';
import { formatReport, runEval } from '../../src/search/eval/runEval';
import { looksSensitive, scrubText } from '../../src/search/eval/scrub';
import { VectorStore } from '../../src/search/hybrid';

describe('the metrics', () => {
  it('counts recall at k and the reciprocal rank', () => {
    expect(recallAt(['a', 'b', 'c'], 'c', 3)).toBe(1);
    expect(recallAt(['a', 'b', 'c'], 'c', 2)).toBe(0);
    expect(reciprocalRank(['a', 'b', 'c'], 'b')).toBe(0.5);
    expect(reciprocalRank(['a'], 'z')).toBe(0);
    expect(summarize([{ ranked: ['a', 'b'], expected: 'b' }, { ranked: ['x'], expected: 'b' }])).toEqual({ queries: 2, recallAt10: 0.5, mrr: 0.25 });
    expect(summarize([])).toEqual({ queries: 0, recallAt10: 0, mrr: 0 });
    expect(sourcesInOrder([{ sourceId: 'b' }, { sourceId: 'a' }, { sourceId: 'b' }])).toEqual(['b', 'a']);
  });
});

describe('the scrubber', () => {
  it('takes out home paths, e-mails and keys, and says when a text holds one', () => {
    expect(scrubText('see /Users/someone/work/x.ts and /home/al/y.ts', '/Users/me')).toBe('see ~/work/x.ts and ~/y.ts');
    expect(scrubText('/Users/me/proj/a.ts', '/Users/me')).toBe('~/proj/a.ts');
    expect(scrubText('mail me@example.org now')).toBe('mail person@example.com now');
    expect(scrubText('token sk-abcdefghijklmnopqrstuvwxyz0123')).toBe('token [redacted]');
    expect(scrubText('commit 0123456789abcdef0123456789abcdef01234567 is fine')).toBe('commit 0123456789abcdef0123456789abcdef01234567 is fine');
    expect(looksSensitive('plain words here')).toBe(false);
    expect(looksSensitive('ghp_abcdefghijklmnopqrstuvwxyz')).toBe(true);
  });
});

describe('the gold set', () => {
  it('is seeded, lifts exact terms from a turn, and paraphrases a prompt', () => {
    const a = seededRandom(1);
    const b = seededRandom(1);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
    expect(exactTerms('Fix useVersionedDraft in historyIndex.ts: TypeError: Cannot read properties of undefined (reading x)')).toEqual(expect.arrayContaining(['useVersionedDraft', 'historyIndex.ts', 'TypeError: Cannot read properties of']));
    expect(exactTerms('short words only')).toEqual([]);
    const made = paraphrase('Please fix the failing test in the agent editor page so the save button works again', seededRandom(3));
    expect(made).toBeTruthy();
    expect(made!.split(' ').length).toBeLessThanOrEqual(12);
    expect(made).not.toContain('please');
    expect(paraphrase('too short', seededRandom(1))).toBeNull();
  });

  it('builds half exact and half paraphrase queries, each pointing at the conversation it came from, and skips terms many conversations share', () => {
    const index = new ChunkIndex(':memory:');
    const turns: GoldTurn[] = [];
    for (let c = 0; c < 8; c++) {
      const conversationId = `claude-code:c${c}`;
      const prompt = `Please fix the failing test in the ${['editor', 'runner', 'bridge', 'window', 'importer', 'watcher', 'facade', 'store'][c]} so the save button works again after the refactor of module${c}`;
      const answer = `Done. The fix is in fixThing${c}Handler inside module${c}.ts; everything shares sharedHelper_common.`;
      turns.push({ conversationId, role: 'user', text: prompt }, { conversationId, role: 'assistant', text: answer });
      index.indexTurn({ sourceId: conversationId, accountId: null, workspaceId: 'ws', vendor: 'claude-code', createdAt: null }, { seq: 1, text: prompt });
      index.indexTurn({ sourceId: conversationId, accountId: null, workspaceId: 'ws', vendor: 'claude-code', createdAt: null }, { seq: 2, text: answer });
    }
    const gold = buildGoldSet(turns, index, { count: 8, seed: 5, now: () => new Date('2026-12-22T00:00:00.000Z'), home: '/Users/me' });
    expect(gold).toMatchObject({ createdAt: '2026-12-22T00:00:00.000Z', source: 'agent-data', seed: 5 });
    const exact = gold.queries.filter((q) => q.kind === 'exact');
    const paraphrases = gold.queries.filter((q) => q.kind === 'paraphrase');
    expect(exact).toHaveLength(4);
    expect(paraphrases).toHaveLength(4);
    for (const q of exact) {
      expect(q.review).toBe(false);
      expect(q.query).not.toBe('sharedHelper_common');
      expect(index.keywordSearch(q.query).map((h) => h.sourceId)).toContain(q.expected.conversationId);
    }
    for (const q of paraphrases) expect(q.review).toBe(true);
    expect(new Set(gold.queries.map((q) => q.id)).size).toBe(8);
    expect(buildGoldSet(turns, index, { count: 8, seed: 5 }).queries.map((q) => q.query)).toEqual(gold.queries.map((q) => q.query));
    index.close();
  });
});

describe('the eval run', () => {
  it('scores keyword, vector and hybrid systems over a gold set and formats a report', async () => {
    const index = new ChunkIndex(':memory:');
    const model = fakeModel(32);
    const source = (id: string) => ({ sourceId: id, accountId: null, workspaceId: 'ws', vendor: 'claude-code', createdAt: null });
    index.indexTurn(source('c1'), { seq: 1, text: 'the sqlite index over the imported turns' });
    index.indexTurn(source('c2'), { seq: 1, text: 'bake sourdough bread at home' });
    index.indexTurn(source('c3'), { seq: 1, text: 'useVersionedDraft keeps the agent editor draft' });
    const store = new VectorStore(index, model.id, model.dims);
    await store.fill(model);
    const gold = {
      createdAt: '', source: 'test', seed: 1,
      queries: [
        { id: 'exact-1', kind: 'exact' as const, query: 'VersionedDraft', expected: { conversationId: 'c3' }, review: false },
        { id: 'paraphrase-1', kind: 'paraphrase' as const, query: 'sqlite turns index', expected: { conversationId: 'c1' }, review: true },
        { id: 'paraphrase-2', kind: 'paraphrase' as const, query: 'nothing matches this', expected: { conversationId: 'c2' }, review: true },
      ],
    };
    const report = await runEval(index, gold, [{ name: 'fake', store, model }]);
    expect(report.queries).toBe(3);
    expect(report.systems.map((s) => s.system)).toEqual(['keyword', 'vector-fake', 'hybrid-fake']);
    const keyword = report.systems.find((s) => s.system === 'keyword')!;
    expect(keyword.exact).toEqual({ queries: 1, recallAt10: 1, mrr: 1 });
    expect(keyword.paraphrase.recallAt10).toBe(0.5);
    const hybrid = report.systems.find((s) => s.system === 'hybrid-fake')!;
    expect(hybrid.all.recallAt10).toBeGreaterThanOrEqual(keyword.all.recallAt10);
    expect(report.details.find((d) => d.id === 'exact-1')?.ranks.keyword).toBe(1);
    expect(formatReport(report)).toContain('hybrid-fake');
    index.close();
  });
});
