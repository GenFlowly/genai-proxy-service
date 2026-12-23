import { identifiers } from '../chunker';
import type { ChunkIndex } from '../chunks';
import { scrubText } from './scrub';

/** One question with the conversation that answers it. */
export interface GoldQuery {
  id: string;
  /** An exact term lifted from a turn, or a paraphrase of a prompt. */
  kind: 'exact' | 'paraphrase';
  query: string;
  expected: { conversationId: string };
  /** Paraphrases are made by rule and want a human's eye. */
  review: boolean;
}

export interface GoldSet {
  createdAt: string;
  source: string;
  seed: number;
  queries: GoldQuery[];
}

/** What the gold set is built from: a conversation's turns, by role. */
export interface GoldTurn {
  conversationId: string;
  role: 'user' | 'assistant';
  text: string;
}

export interface GoldSetOptions {
  count?: number;
  seed?: number;
  source?: string;
  now?: () => Date;
  /** The home folder scrubbed out of the queries. */
  home?: string;
  /** The most conversations an exact term may appear in and still count as finding one. */
  maxSpread?: number;
}

/** A small, fast, seeded generator (mulberry32), so a gold set is the same for the same folder and seed. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<T>(items: T[], random: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const ERROR_LINE = /\b(?:Error|TypeError|ReferenceError|SyntaxError|RangeError|ERR_[A-Z_]+|ENOENT|EACCES|ECONNREFUSED|ETIMEDOUT)\b[^\n]{0,60}/g;

/** The exact terms a turn offers: identifiers, file names and error strings, longest first. */
export function exactTerms(text: string): string[] {
  const terms = new Set<string>();
  for (const name of identifiers(text, 50)) if (name.length >= 6 && !/^https?:/.test(name) && !/^\d/.test(name)) terms.add(name);
  for (const match of text.matchAll(ERROR_LINE)) {
    const line = match[0].replace(/\s+/g, ' ').trim();
    if (line.length >= 12) terms.add(line.split(' ').slice(0, 5).join(' '));
  }
  return [...terms].sort((a, b) => b.length - a.length);
}

const STOP = new Set(['the', 'a', 'an', 'and', 'or', 'but', 'to', 'of', 'in', 'on', 'for', 'with', 'is', 'are', 'was', 'be', 'it', 'this', 'that', 'these', 'those', 'i', 'you', 'we', 'me', 'my', 'our', 'please', 'can', 'could', 'should', 'would', 'do', 'does', 'did', 'so', 'then', 'now', 'just', 'also', 'as', 'at', 'by', 'from', 'into', 'if', 'not', 'no', 'yes', 'ok', 'okay', 'let', "let's", 'make', 'sure']);

const SYNONYMS: Record<string, string> = {
  fix: 'repair', fixed: 'repaired', bug: 'defect', error: 'failure', errors: 'failures', test: 'spec', tests: 'specs', add: 'create', remove: 'delete', delete: 'remove',
  show: 'display', page: 'screen', button: 'control', list: 'enumerate', file: 'module', files: 'modules', change: 'modify', update: 'revise', check: 'verify',
  build: 'compile', run: 'execute', write: 'author', read: 'load', open: 'launch', close: 'shut', start: 'begin', stop: 'halt', fast: 'quick', slow: 'sluggish',
  big: 'large', small: 'little', new: 'fresh', old: 'previous', wrong: 'incorrect', right: 'correct', app: 'application', user: 'person', users: 'people',
};

/**
 * A paraphrase by rule: the prompt's content words, a few swapped for synonyms, the order of the
 * two halves swapped, and at most twelve words. Crude on purpose: a human reviews them.
 */
export function paraphrase(text: string, random: () => number): string | null {
  const words = text.toLowerCase().replace(/```[\s\S]*?```/g, ' ').replace(/[^a-z0-9_.'\s-]/g, ' ').split(/\s+/).filter((w) => w && !STOP.has(w) && !/^[\d.-]+$/.test(w));
  if (words.length < 5) return null;
  const swapped = words.map((w) => (SYNONYMS[w] && random() < 0.6 ? SYNONYMS[w] : w));
  const half = Math.floor(swapped.length / 2);
  const reordered = [...swapped.slice(half), ...swapped.slice(0, half)];
  return reordered.slice(0, 12).join(' ');
}

/** How many conversations a term's chunks fall in, by the index's own words then trigram search. */
function spread(index: ChunkIndex, term: string): number {
  return new Set(index.keywordSearch(term, { kind: 'turn' }, 50).map((h) => h.sourceId)).size;
}

/**
 * Builds a gold set from turns: half exact terms sampled from turns (identifiers, file names, error
 * strings that few conversations share), half paraphrases of prompts, each with the conversation it
 * came from. Queries are scrubbed of paths, e-mails and keys; nothing else of the turns is kept.
 */
export function buildGoldSet(turns: GoldTurn[], index: ChunkIndex, options: GoldSetOptions = {}): GoldSet {
  const count = options.count ?? 50;
  const seed = options.seed ?? 42;
  const random = seededRandom(seed);
  const maxSpread = options.maxSpread ?? 2;
  const home = options.home;
  const queries: GoldQuery[] = [];
  const usedTerms = new Set<string>();
  const usedConversations = new Set<string>();
  const exactTarget = Math.ceil(count / 2);
  for (const turn of shuffle(turns, random)) {
    if (queries.length >= exactTarget) break;
    if (usedConversations.has(turn.conversationId)) continue;
    for (const term of shuffle(exactTerms(turn.text), random).slice(0, 6)) {
      const query = scrubText(term, home);
      if (query !== term || usedTerms.has(query)) continue;
      const found = spread(index, query);
      if (found < 1 || found > maxSpread) continue;
      usedTerms.add(query);
      usedConversations.add(turn.conversationId);
      queries.push({ id: `exact-${queries.length + 1}`, kind: 'exact', query, expected: { conversationId: turn.conversationId }, review: false });
      break;
    }
  }
  const paraphrases: GoldQuery[] = [];
  const paraphrased = new Set<string>();
  for (const turn of shuffle(turns.filter((t) => t.role === 'user' && t.text.length >= 60 && t.text.length <= 1200), random)) {
    if (paraphrases.length >= count - queries.length) break;
    if (paraphrased.has(turn.conversationId)) continue;
    const made = paraphrase(turn.text, random);
    if (!made) continue;
    const query = scrubText(made, home);
    if (query !== made) continue;
    paraphrased.add(turn.conversationId);
    paraphrases.push({ id: `paraphrase-${paraphrases.length + 1}`, kind: 'paraphrase', query, expected: { conversationId: turn.conversationId }, review: true });
  }
  return { createdAt: (options.now ?? (() => new Date()))().toISOString(), source: options.source ?? 'agent-data', seed, queries: [...queries, ...paraphrases] };
}
