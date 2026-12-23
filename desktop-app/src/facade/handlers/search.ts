import type { ChunkFilters } from '../../search/chunks';
import type { HybridHit } from '../../search/hybrid';
import type { SearchResult } from '../../search/searchService';
import type { BuildStore } from '../../store/buildStore';
import type { Handler } from '../types';
import { json, refuse } from './replies';

/** The part of the search service the handler needs: a hybrid search within filters. */
export interface LocalSearch {
  search(query: string, filters: ChunkFilters, limit: number): Promise<SearchResult>;
}

/** The proxy's limits (SearchActivity). */
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;
/** Chunks taken before grouping: both fusion sides in full, so a conversation with many hits still shows once. */
const CHUNK_CANDIDATES = 100;
const SNIPPET_CHARS = 160;

/** The proxy's SearchResultItem (models/api/SearchModels.kt). */
export interface SearchResultItem {
  type: 'conversation';
  key: string;
  title: string | null;
  snippet: string;
  score: number | null;
  matchedChunks: number;
  createdAt: string | null;
  match: 'semantic' | 'keyword';
}

/** A window of the text around the first query word, with no marks: the proxy's snippet is plain. */
export function excerpt(text: string, query: string, window = SNIPPET_CHARS): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const lower = flat.toLowerCase();
  const words = query.toLowerCase().split(/\s+/).filter(Boolean).sort((a, b) => b.length - a.length);
  let at = -1;
  for (const word of words) {
    const found = lower.indexOf(word);
    if (found >= 0 && (at < 0 || found < at)) at = found;
  }
  if (at < 0 || flat.length <= window) return flat.length > window ? `${flat.slice(0, window).trimEnd()}…` : flat;
  const start = Math.max(0, at - Math.floor(window / 3));
  const end = Math.min(flat.length, start + window);
  return `${start > 0 ? '…' : ''}${flat.slice(start, end).trim()}${end < flat.length ? '…' : ''}`;
}

/** The hits grouped by conversation, best first, each as the proxy's result item. */
export function groupByConversation(store: BuildStore, partition: string, hits: HybridHit[], query: string, mode: SearchResult['mode']): SearchResultItem[] {
  const groups = new Map<string, { best: HybridHit; count: number }>();
  for (const hit of hits) {
    const group = groups.get(hit.chunk.sourceId);
    if (group) group.count++;
    else groups.set(hit.chunk.sourceId, { best: hit, count: 1 });
  }
  const results: SearchResultItem[] = [];
  for (const [conversationId, { best, count }] of groups) {
    const conversation = store.conversation(partition, conversationId);
    if (!conversation) continue;
    results.push({
      type: 'conversation',
      key: conversationId,
      title: conversation.title?.trim() || null,
      snippet: excerpt(best.chunk.text, query),
      score: best.score,
      matchedChunks: count,
      createdAt: best.chunk.createdAt ?? conversation.createdAt,
      match: mode === 'semantic' && best.vectorRank !== null ? 'semantic' : 'keyword',
    });
  }
  return results;
}

/**
 * GET /search?q&types&space=build&limit (UA-473, design rule 27): the partition's Build
 * conversations whose messages match, by words and by meaning, grouped by conversation with the
 * best chunk's excerpt, in the proxy's SearchResponse shape. Only conversations live in Build;
 * a `types` that leaves them out finds nothing. The chat space and memories are the server's
 * (the route table forwards them).
 */
export function searchHandlers(store: BuildStore, search: LocalSearch): Record<string, Handler> {
  return {
    'search.unified': async (request) => {
      const query = request.query.get('q')?.trim() ?? '';
      if (!query) return refuse(400, 'MISSING_PARAMETER', { name: 'q' });
      const raw = Number.parseInt(request.query.get('limit') ?? '', 10);
      const limit = Math.min(MAX_LIMIT, Math.max(1, Number.isFinite(raw) ? raw : DEFAULT_LIMIT));
      const types = request.query.get('types')?.split(',').map((t) => t.trim().toLowerCase()).filter(Boolean) ?? [];
      if (types.length && !types.includes('conversation')) return json({ results: [] });
      const { hits, mode } = await search.search(query, { accountId: request.partition, kind: 'message' }, CHUNK_CANDIDATES);
      return json({ results: groupByConversation(store, request.partition, hits, query, mode).slice(0, limit) });
    },
  };
}
