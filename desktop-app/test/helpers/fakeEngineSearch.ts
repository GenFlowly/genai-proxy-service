import type { AgentDataDocument, AgentDataHit, AgentDataKind, AgentDataQuery, AgentDataResult } from '../../src/engine/search';

/**
 * The sidecar's agent-data search in memory, for tests of what feeds and asks it: documents by
 * kind and id with their rev, and a search that finds a document holding every query word
 * (case-insensitive, as a substring), ranked by how often the words occur, then by insertion.
 */
export class FakeEngineSearch {
  readonly docs: Record<AgentDataKind, Map<string, AgentDataDocument>> = { turn: new Map(), note: new Map() };
  readonly calls: string[] = [];

  private idOf(kind: AgentDataKind, doc: AgentDataDocument): string {
    return kind === 'turn' ? `${doc.conversationId}:${doc.seq}` : String(doc.path);
  }

  async revs(kind: AgentDataKind): Promise<Map<string, string>> {
    this.calls.push(`revs ${kind}`);
    return new Map([...this.docs[kind]].map(([id, doc]) => [id, doc.rev]));
  }

  async documents(kind: AgentDataKind, documents: AgentDataDocument[]): Promise<{ changed: number; skipped: number; refused: number }> {
    this.calls.push(`documents ${kind} ${documents.length}`);
    for (const doc of documents) this.docs[kind].set(this.idOf(kind, doc), doc);
    return { changed: documents.length, skipped: 0, refused: 0 };
  }

  async keep(kind: AgentDataKind, ids: string[]): Promise<number> {
    const wanted = new Set(ids);
    let removed = 0;
    for (const id of [...this.docs[kind].keys()]) {
      if (!wanted.has(id)) {
        this.docs[kind].delete(id);
        removed++;
      }
    }
    return removed;
  }

  async query(query: string, options: AgentDataQuery): Promise<AgentDataResult> {
    const words = query.toLowerCase().split(/\s+/).map((w) => w.replace(/["*]/g, '')).filter(Boolean);
    const hits: AgentDataHit[] = [];
    for (const kind of options.kinds ?? (['turn', 'note'] as AgentDataKind[])) {
      for (const [id, doc] of this.docs[kind]) {
        if (options.workspaceIds && !options.workspaceIds.includes(doc.workspaceId)) continue;
        const text = doc.text.toLowerCase();
        if (!words.length || !words.every((w) => text.includes(w))) continue;
        const score = words.reduce((sum, w) => sum + text.split(w).length - 1, 0);
        const [sourceId, sourceRef] = kind === 'turn' ? [String(doc.conversationId), String(doc.seq)] : [id, '1'];
        hits.push({ kind, sourceId, sourceRef, workspaceId: doc.workspaceId, vendor: doc.vendor, createdAt: doc.createdAt, text: doc.text, chunk: 0, score, keywordRank: null, vectorRank: null });
      }
    }
    hits.sort((a, b) => b.score - a.score);
    return { hits: hits.slice(0, options.limit), mode: 'keyword' };
  }

  /** The notes holding any word of the prompt, most occurrences first. */
  async rankNotes(prompt: string, workspaceIds: string[]): Promise<string[]> {
    const words = prompt.toLowerCase().split(/\W+/).filter((w) => w.length > 2);
    const scored = [...this.docs.note].filter(([, doc]) => workspaceIds.includes(doc.workspaceId))
      .map(([id, doc]) => [id, words.reduce((sum, w) => sum + doc.text.toLowerCase().split(w).length - 1, 0)] as const)
      .filter(([, score]) => score > 0)
      .sort((a, b) => b[1] - a[1]);
    return scored.map(([id]) => id);
  }
}
