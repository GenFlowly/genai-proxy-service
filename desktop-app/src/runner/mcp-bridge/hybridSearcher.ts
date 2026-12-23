import type { AgentDataStore } from '../../agent-data/store';
import type { ChunkIndex } from '../../search/chunks';
import type { HybridHit } from '../../search/hybrid';
import type { SearchResult } from '../../search/searchService';
import { chunkKindOf, keywordSearcher, recallReaders } from './keywordSearcher';
import type { RecallFilters, RecallHit, Searcher } from './recall';

/** What the hybrid searcher asks of the search service: a search within filters, and whether its model is up. */
export interface HybridSearch {
  search(query: string, filters: { accountId?: string | null; workspaceId?: string; kind?: 'turn' | 'note' | 'message' }, limit: number): Promise<SearchResult>;
  readonly modelReady: boolean;
}

/**
 * The recall tools' searcher over the search service (UA-477): keyword and vector hits fused,
 * per workspace record the job may see and merged by score, while the active model's worker is
 * up; the keyword-only searcher's answer while it isn't, so a run never waits on a model load.
 * Both read the hits' sources and read_memory's text through the same readers, inside the agent
 * data folder only.
 */
export function hybridSearcher(store: AgentDataStore, index: ChunkIndex, search: HybridSearch): Searcher {
  const readers = recallReaders(store);
  const keyword = keywordSearcher(store, index, readers);
  return {
    async search(query: string, filters: RecallFilters, limit: number): Promise<RecallHit[]> {
      if (!search.modelReady) return keyword.search(query, filters, limit);
      const kind = chunkKindOf(filters.kind);
      const found: HybridHit[] = [];
      for (const workspaceId of filters.workspaceIds) {
        const { hits } = await search.search(query, { accountId: null, workspaceId, ...(kind && { kind }) }, limit * 2);
        found.push(...hits);
      }
      found.sort((a, b) => b.score - a.score || a.chunkId - b.chunkId);
      const hits: RecallHit[] = [];
      const seen = new Set<string>();
      for (const hit of found) {
        const { chunk } = hit;
        if (!filters.workspaceIds.includes(chunk.workspaceId) || (kind && chunk.kind !== kind)) continue;
        const made = readers.hitFor(chunk, query, filters.workspaceIds);
        if (!made || seen.has(made.ref)) continue;
        seen.add(made.ref);
        hits.push(made);
        if (hits.length >= limit) break;
      }
      return hits;
    },
    read: (ref, offset, filters) => readers.read(ref, offset, filters),
  };
}
