/** A note's frontmatter: its top-level keys, and every line as written, so nested blocks survive. */
export interface Frontmatter {
  fields: Record<string, string>;
  lines: string[];
}

export interface ParsedNote {
  frontmatter: Frontmatter | null;
  body: string;
}

const KEY_LINE = /^([A-Za-z_][\w-]*):[ \t]*(.*)$/;

export function parseNote(text: string): ParsedNote {
  const normalized = text.replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) return { frontmatter: null, body: normalized };
  const end = normalized.indexOf('\n---', 4);
  if (end < 0) return { frontmatter: null, body: normalized };
  const after = normalized.indexOf('\n', end + 1);
  const lines = normalized.slice(4, end).split('\n');
  const fields: Record<string, string> = {};
  for (const line of lines) {
    const match = KEY_LINE.exec(line);
    // A key with nothing after it opens a nested block, which is kept as lines only.
    if (match && match[2].trim()) fields[match[1]] = unquote(match[2]);
  }
  return { frontmatter: { fields, lines }, body: after < 0 ? '' : normalized.slice(after + 1) };
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))) {
    try {
      return trimmed.startsWith('"') ? (JSON.parse(trimmed) as string) : trimmed.slice(1, -1);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function quote(value: string): string {
  return /^[\w .,:/@()-]*$/.test(value) && !/^\s|\s$/.test(value) && value !== '' ? value : JSON.stringify(value);
}

/** The frontmatter with these keys set: an existing key's line is replaced, a new one appended. */
export function withFields(frontmatter: Frontmatter | null, extra: Record<string, string>): Frontmatter {
  const lines = [...(frontmatter?.lines ?? [])];
  const fields = { ...(frontmatter?.fields ?? {}) };
  for (const [key, value] of Object.entries(extra)) {
    const line = `${key}: ${quote(value)}`;
    const at = lines.findIndex((l) => KEY_LINE.exec(l)?.[1] === key);
    if (at >= 0) lines[at] = line;
    else lines.push(line);
    fields[key] = value;
  }
  return { fields, lines };
}

export function serializeNote(frontmatter: Frontmatter, body: string): string {
  return `---\n${frontmatter.lines.join('\n')}\n---\n${body.startsWith('\n') ? body.slice(1) : body}`;
}
