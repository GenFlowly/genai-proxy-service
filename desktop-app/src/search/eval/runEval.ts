import type { ChunkIndex } from '../chunks';
import type { EmbeddingModel } from '../embedding/types';
import { fuse, VectorStore } from '../hybrid';
import type { GoldQuery, GoldSet } from './goldSet';
import { sourcesInOrder, summarize, Summary } from './metrics';

/** A vector system under evaluation: a filled store and the model that fills it. */
export interface VectorSystem {
  name: string;
  store: VectorStore;
  model: EmbeddingModel;
}

export interface EvalOptions {
  /** How many hits each side gives before fusion and before counting sources. */
  candidates?: number;
  k?: number;
}

export interface SystemReport {
  system: string;
  all: Summary;
  exact: Summary;
  paraphrase: Summary;
}

export interface EvalReport {
  queries: number;
  systems: SystemReport[];
  /** Per query, the rank of the expected conversation under each system (0 when not found). */
  details: { id: string; kind: GoldQuery['kind']; ranks: Record<string, number> }[];
}

function rankOf(ranked: string[], expected: string): number {
  const at = ranked.indexOf(expected);
  return at < 0 ? 0 : at + 1;
}

/**
 * Recall@10 and MRR over the gold set for keyword search alone, each vector system alone, and the
 * hybrid of keyword with each vector system, all ranking conversations by their best chunk.
 */
export async function runEval(index: ChunkIndex, gold: GoldSet, vectorSystems: VectorSystem[], options: EvalOptions = {}): Promise<EvalReport> {
  const candidates = options.candidates ?? 50;
  const rankings = new Map<string, { kind: GoldQuery['kind']; ranked: string[]; expected: string }[]>();
  const add = (system: string, query: GoldQuery, ranked: string[]) => {
    const list = rankings.get(system) ?? [];
    list.push({ kind: query.kind, ranked, expected: query.expected.conversationId });
    rankings.set(system, list);
  };
  const details: EvalReport['details'] = [];
  for (const query of gold.queries) {
    const keyword = index.keywordSearch(query.query, { kind: 'turn' }, candidates);
    const ranks: Record<string, number> = {};
    const keywordRanked = sourcesInOrder(keyword);
    add('keyword', query, keywordRanked);
    ranks.keyword = rankOf(keywordRanked, query.expected.conversationId);
    for (const system of vectorSystems) {
      const [vector] = await system.model.embed([`${system.model.queryPrefix}${query.query}`]);
      const hits = system.store.search(vector, { kind: 'turn' }, candidates);
      const vectorRanked = sourcesInOrder(index.chunks(hits.map((h) => h.chunkId)));
      add(`vector-${system.name}`, query, vectorRanked);
      ranks[`vector-${system.name}`] = rankOf(vectorRanked, query.expected.conversationId);
      const hybrid = sourcesInOrder(fuse(index, keyword, hits, candidates * 2, options.k).map((h) => h.chunk));
      add(`hybrid-${system.name}`, query, hybrid);
      ranks[`hybrid-${system.name}`] = rankOf(hybrid, query.expected.conversationId);
    }
    details.push({ id: query.id, kind: query.kind, ranks });
  }
  const systems: SystemReport[] = [...rankings.entries()].map(([system, results]) => ({
    system,
    all: summarize(results),
    exact: summarize(results.filter((r) => r.kind === 'exact')),
    paraphrase: summarize(results.filter((r) => r.kind === 'paraphrase')),
  }));
  return { queries: gold.queries.length, systems, details };
}

/** The report as lines for a terminal. */
export function formatReport(report: EvalReport): string {
  const lines = [`${report.queries} queries`, 'system                 R@10 all  MRR all   R@10 exact  MRR exact   R@10 para  MRR para'];
  for (const s of report.systems) {
    lines.push(`${s.system.padEnd(22)} ${s.all.recallAt10.toFixed(3).padStart(8)} ${s.all.mrr.toFixed(3).padStart(8)}   ${s.exact.recallAt10.toFixed(3).padStart(10)} ${s.exact.mrr.toFixed(3).padStart(9)}   ${s.paraphrase.recallAt10.toFixed(3).padStart(9)} ${s.paraphrase.mrr.toFixed(3).padStart(8)}`);
  }
  return lines.join('\n');
}
