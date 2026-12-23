/** Whether the expected item is in the first k of a ranking. */
export function recallAt(ranked: string[], expected: string, k: number): number {
  return ranked.slice(0, k).includes(expected) ? 1 : 0;
}

/** 1 / the rank of the expected item, 0 when it is not there. */
export function reciprocalRank(ranked: string[], expected: string): number {
  const at = ranked.indexOf(expected);
  return at < 0 ? 0 : 1 / (at + 1);
}

export interface Summary {
  queries: number;
  recallAt10: number;
  mrr: number;
}

export function summarize(results: { ranked: string[]; expected: string }[]): Summary {
  const n = results.length;
  if (!n) return { queries: 0, recallAt10: 0, mrr: 0 };
  const recall = results.reduce((sum, r) => sum + recallAt(r.ranked, r.expected, 10), 0) / n;
  const mrr = results.reduce((sum, r) => sum + reciprocalRank(r.ranked, r.expected), 0) / n;
  return { queries: n, recallAt10: round(recall), mrr: round(mrr) };
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/** Hits with a source each, as the distinct sources in rank order. */
export function sourcesInOrder(hits: { sourceId: string }[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const hit of hits) {
    if (seen.has(hit.sourceId)) continue;
    seen.add(hit.sourceId);
    out.push(hit.sourceId);
  }
  return out;
}
