/**
 * An instruction's blocks as the one text every reader uses, rendered exactly as the proxy's
 * InstructionRenderer does: the fixtures exported from its tests (test/facade/fixtures/render/,
 * refreshed by scripts/refreshRenderFixtures.js) hold the two to the same bytes.
 */

/** One piece of an instruction's content (the proxy's InstructionBlock), discriminated by `type`. */
export type InstructionBlock =
  | { type: 'text'; text: string }
  /** A part placed by id: pinned to `version`, or following its latest when null. */
  | { type: 'part'; partId: string; version: number | null }
  /** A part written in a draft that doesn't exist yet; committing makes it a part. */
  | { type: 'newpart'; name: string; text: string };

export type PartBlock = Extract<InstructionBlock, { type: 'part' }>;

/** The part text a published part block rendered with (FrozenPart). */
export interface FrozenPart {
  name: string;
  version: number;
  text: string;
}

const SEPARATOR = '\n\n';

/** A segment without spaces, tabs, CR and LF at either end; any other whitespace (a non-breaking space) stays. */
export function trimSegment(segment: string): string {
  return segment.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
}

/**
 * Exactly one text block renders as it is. Otherwise each block gives a segment (a part block the
 * text `partText` finds for it, else its `frozen` text), trimmed; empty segments are dropped and
 * the rest joined by one blank line.
 */
export function renderBlocks(blocks: readonly InstructionBlock[], frozen: Readonly<Record<string, FrozenPart>> = {}, partText: (block: PartBlock) => string | null = () => null): string {
  if (blocks.length === 1 && blocks[0].type === 'text') return blocks[0].text;
  const segments: string[] = [];
  for (const block of blocks) {
    const segment = block.type === 'part' ? (partText(block) ?? frozen[block.partId]?.text ?? null) : block.text;
    if (segment === null) continue;
    const trimmed = trimSegment(segment);
    if (trimmed) segments.push(trimmed);
  }
  return segments.join(SEPARATOR);
}

/**
 * `blocks` with `partId`'s box turned into `text`, and every run of text blocks side by side joined
 * into one the way `renderBlocks` joins segments (the proxy's InstructionRenderer.partAsText): the
 * instruction reads the same, and the sheet shows one paragraph break where the box was.
 */
export function partAsText(blocks: readonly InstructionBlock[], partId: string, text: string): InstructionBlock[] {
  const joined: InstructionBlock[] = [];
  let run: string[] = [];
  const flush = () => {
    if (run.length === 1) joined.push({ type: 'text', text: run[0] });
    else if (run.length > 1) joined.push({ type: 'text', text: run.map(trimSegment).filter(Boolean).join(SEPARATOR) });
    run = [];
  };
  for (const block of blocks) {
    if (block.type === 'text') run.push(block.text);
    else if (block.type === 'part' && block.partId === partId) run.push(text);
    else {
      flush();
      joined.push(block);
    }
  }
  flush();
  return joined;
}

/** A block from JSON as the proxy reads one leniently (missing text is empty, missing version follows latest); null for anything else. */
function blockOf(value: unknown): InstructionBlock | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const block = value as Record<string, unknown>;
  const text = (key: string) => (block[key] === undefined || block[key] === null ? '' : typeof block[key] === 'string' ? (block[key] as string) : null);
  switch (block.type) {
    case 'text': {
      const t = text('text');
      return t === null ? null : { type: 'text', text: t };
    }
    case 'part': {
      if (typeof block.partId !== 'string') return null;
      const version = block.version === undefined || block.version === null ? null : typeof block.version === 'number' && Number.isInteger(block.version) ? block.version : undefined;
      return version === undefined ? null : { type: 'part', partId: block.partId, version };
    }
    case 'newpart': {
      const name = text('name');
      const t = text('text');
      return name === null || t === null ? null : { type: 'newpart', name, text: t };
    }
    default:
      return null;
  }
}

/** The blocks of a JSON value, or null when it isn't a list of blocks. */
export function blocksOf(value: unknown): InstructionBlock[] | null {
  if (!Array.isArray(value)) return null;
  const blocks = value.map(blockOf);
  return blocks.every((b): b is InstructionBlock => b !== null) ? blocks : null;
}

/** A map of frozen parts from JSON, the well-formed entries only; any id is a plain key, as in the proxy's map (no prototype to reach). */
export function frozenOf(value: unknown): Record<string, FrozenPart> {
  const out = Object.create(null) as Record<string, FrozenPart>;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [id, entry] of Object.entries(value as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    out[id] = { name: typeof e.name === 'string' ? e.name : '', version: typeof e.version === 'number' ? e.version : 0, text: typeof e.text === 'string' ? e.text : '' };
  }
  return out;
}
