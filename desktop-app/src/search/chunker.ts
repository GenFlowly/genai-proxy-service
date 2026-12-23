/** What a text is cut into for the index: pieces of about one embedding's worth, with a tokens estimate. */
export interface TextChunk {
  text: string;
  tokens: number;
}

/** About 512 tokens of English or code, in characters. */
export const CHUNK_CHARS = 2000;

/** A note up to this long goes in whole. */
export const NOTE_WHOLE_CHARS = 2000;

/** A rough token count: the model's tokenizer is the truth, this is for budgets and display. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function pieceOf(text: string): TextChunk {
  return { text, tokens: estimateTokens(text) };
}

/** Cuts a run of text longer than the limit at line ends, then hard at the limit. */
function cutLong(text: string, limit: number): string[] {
  const out: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    let at = rest.lastIndexOf('\n', limit);
    if (at < limit / 2) at = rest.lastIndexOf(' ', limit);
    if (at < limit / 2) at = limit;
    out.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trim();
  }
  if (rest) out.push(rest);
  return out.filter(Boolean);
}

/** Packs parts into pieces up to the limit, in order, each part whole when it fits. */
function pack(parts: string[], limit: number): string[] {
  const out: string[] = [];
  let current = '';
  for (const part of parts) {
    if (part.length > limit) {
      if (current) out.push(current);
      current = '';
      out.push(...cutLong(part, limit));
      continue;
    }
    const joined = current ? `${current}\n\n${part}` : part;
    if (joined.length > limit) {
      out.push(current);
      current = part;
    } else current = joined;
  }
  if (current) out.push(current);
  return out;
}

function paragraphs(text: string): string[] {
  return text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
}

/** A turn or a message: whole when it fits, else its paragraphs packed up to the limit. */
export function chunkTurn(text: string, limit = CHUNK_CHARS): TextChunk[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= limit) return [pieceOf(trimmed)];
  return pack(paragraphs(trimmed), limit).map(pieceOf);
}

/** Splits a markdown note on its headings; each section keeps its heading line. */
function sections(text: string): string[] {
  const lines = text.split('\n');
  const out: string[] = [];
  let current: string[] = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (!inFence && /^#{1,6}\s/.test(line) && current.join('\n').trim()) {
      out.push(current.join('\n').trim());
      current = [];
    }
    current.push(line);
  }
  if (current.join('\n').trim()) out.push(current.join('\n').trim());
  return out;
}

/** A note: whole up to the note limit, else by heading, and a long section by its paragraphs. */
export function chunkNote(text: string, whole = NOTE_WHOLE_CHARS, limit = CHUNK_CHARS): TextChunk[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= whole) return [pieceOf(trimmed)];
  return sections(trimmed).flatMap((section) => (section.length <= limit ? [section] : pack(paragraphs(section), limit))).map(pieceOf);
}

/**
 * The identifier-like words in a text, for the trigram index: names with an underscore or an inner
 * capital, file names, paths, and words mixing letters and digits. Plain words are the FTS index's.
 */
export function identifiers(text: string, max = 200): string[] {
  const seen = new Set<string>();
  for (const match of text.matchAll(/[A-Za-z0-9_$][\w$./:-]*/g)) {
    const word = match[0].replace(/^[./:-]+|[./:-]+$/g, '');
    if (word.length < 4 || word.length > 120 || seen.has(word)) continue;
    const identifier = /_/.test(word) || /[a-z][A-Z]/.test(word) || /[A-Za-z]\.[A-Za-z]/.test(word) || /\//.test(word) || (/\d/.test(word) && /[A-Za-z]/.test(word));
    if (!identifier) continue;
    seen.add(word);
    if (seen.size >= max) break;
  }
  return [...seen];
}
