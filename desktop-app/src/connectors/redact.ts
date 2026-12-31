/**
 * safe_client.redact, for the connector gateway (engine/connectorGateway.ts): a key a server sends
 * back, as it is or as a URL, JSON, HTML or base64 writes it, is taken out of the answer before the
 * sidecar reads it. Each key is replaced by a text of the caller's choice (the gateway's marker for
 * the credential, which the engine's own redact then shows as `[redacted]`). The forms are the
 * cloud's, checked against its Python (test/connectors/fixtures/golden/redaction.json).
 */

/** The characters Python's str.isspace() counts, which str.strip() and str.split() go by. */
const PY_SPACE = new Set([...'\t\n\x0b\x0c\r\x1c\x1d\x1e\x1f \x85\xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000']);

const chars = (text: string): string[] => Array.from(text);
const length = (text: string): number => chars(text).length;

function pyStrip(text: string): string {
  const all = chars(text);
  let start = 0;
  let end = all.length;
  while (start < end && PY_SPACE.has(all[start])) start++;
  while (end > start && PY_SPACE.has(all[end - 1])) end--;
  return all.slice(start, end).join('');
}

function pySplit(text: string): string[] {
  const words: string[] = [];
  let word = '';
  for (const c of chars(text)) {
    if (PY_SPACE.has(c)) {
      if (word) words.push(word);
      word = '';
    } else word += c;
  }
  if (word) words.push(word);
  return words;
}

const ALWAYS_SAFE = /[A-Za-z0-9_.\-~]/;

/** urllib.parse.quote: UTF-8, every byte outside the always-safe characters and `safe` as %XX. */
function quote(text: string, safe: string): string {
  let out = '';
  for (const c of chars(text)) {
    if (c.length === 1 && (ALWAYS_SAFE.test(c) || safe.includes(c))) {
      out += c;
      continue;
    }
    for (const byte of Buffer.from(c, 'utf8')) out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

const quotePlus = (text: string): string => (text.includes(' ') ? quote(text, ' ').replace(/ /g, '+') : quote(text, ''));

const JSON_ESCAPES: Readonly<Record<string, string>> = { '"': '\\"', '\\': '\\\\', '\n': '\\n', '\r': '\\r', '\t': '\\t', '\b': '\\b', '\f': '\\f' };

/** json.dumps(text)[1:-1], with or without ensure_ascii. */
function jsonInside(text: string, asciiOnly: boolean): string {
  let out = '';
  for (const c of chars(text)) {
    if (JSON_ESCAPES[c]) out += JSON_ESCAPES[c];
    else if (c.codePointAt(0)! < 0x20) out += `\\u${c.codePointAt(0)!.toString(16).padStart(4, '0')}`;
    else if (asciiOnly && c.codePointAt(0)! > 0x7e) {
      for (let i = 0; i < c.length; i++) out += `\\u${c.charCodeAt(i).toString(16).padStart(4, '0')}`;
    } else out += c;
  }
  return out;
}

/** What JSON writers put as \uXXXX so that a page can hold it: Go and PHP, Gson, .NET. */
const JSON_FOR_A_PAGE = ['&<>', "&<>='", '&<>"\'+'];

function forAPage(text: string, characters: string, upper: boolean): string {
  let out = text;
  for (const c of characters) {
    const hex = c.charCodeAt(0).toString(16).padStart(4, '0');
    out = out.split(c === '"' ? '\\"' : c).join(`\\u${upper ? hex.toUpperCase() : hex}`);
  }
  return out;
}

const htmlEscape = (text: string, quotes: boolean): string => {
  const out = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return quotes ? out.replace(/"/g, '&quot;').replace(/'/g, '&#x27;') : out;
};

/** How HTML writers differ from html.escape: Go, PHP, .NET, Handlebars, Mustache. */
const HTML_WRITERS: readonly (readonly [string, string][])[] = [
  [['&quot;', '&#34;'], ['&#x27;', '&#39;'], ['+', '&#43;']], [['&#x27;', '&#039;']], [['+', '&#x2B;']],
  [['=', '&#x3D;'], ['`', '&#x60;']], [['=', '&#x3D;'], ['`', '&#x60;'], ['/', '&#x2F;']],
];

/** safe_client._spellings: `value` as it is, and as a URL (or one inside another), JSON and HTML write it. */
export function spellings(value: string): Set<string> {
  const quoted = new Set([quotePlus(value), ...['', '/', "!'()*", ";,/?:@&=+$#!'()*"].map((safe) => quote(value, safe))]);
  for (const once of [...quoted]) quoted.add(quote(once, ''));
  for (const form of [...quoted]) quoted.add(form.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase()));
  const escaped = new Set([jsonInside(value, true), jsonInside(value, false)]);
  for (const form of [...escaped]) for (const characters of JSON_FOR_A_PAGE) for (const upper of [false, true]) escaped.add(forAPage(form, characters, upper));
  for (const form of [...escaped]) escaped.add(form.replace(/\//g, '\\/'));
  const page = new Set([htmlEscape(value, true), htmlEscape(value, false)]);
  for (const writer of HTML_WRITERS) {
    let form = htmlEscape(value, true);
    for (const [character, reference] of writer) form = form.split(character).join(reference);
    page.add(form);
  }
  return new Set([value, ...quoted, ...escaped, ...page]);
}

/** UTF-8 of `text` as Python's encode('utf-8', 'replace') makes it: a lone surrogate becomes '?'. */
function utf8Replace(text: string): Buffer {
  return Buffer.from(chars(text).map((c) => (c.length === 1 && c >= '\ud800' && c <= '\udfff' ? '?' : c)).join(''), 'utf8');
}

/** safe_client._base64_cores: what base64 makes of `value` wherever it starts in a group of three bytes, in both alphabets. */
export function base64Cores(value: string): Set<string> {
  const raw = utf8Replace(value);
  const cores = new Set<string>();
  for (const [before, skipped] of [[0, 0], [1, 2], [2, 3]] as const) {
    const encoded = Buffer.concat([Buffer.alloc(before), raw]).toString('base64');
    const shared = [0, 3, 2][(before + raw.length) % 3];
    cores.add(encoded.slice(skipped, encoded.length - shared));
  }
  for (const core of [...cores]) cores.add(core.replace(/\+/g, '-').replace(/\//g, '_'));
  return cores;
}

/** A text to take out of an answer, and what goes in its place. */
export interface Needle {
  form: string;
  replacement: string;
}

/**
 * safe_client._needles, each secret with its own replacement: every text that would show one, the
 * longest first. A value of several words also counts by its long words; values under 6 characters
 * are left out, as replacing them would take the text apart.
 */
export function needles(secrets: readonly { value: string; replacement: string }[]): Needle[] {
  const values = new Map<string, string>();
  for (const { value, replacement } of secrets) {
    if (typeof value !== 'string') continue;
    const stripped = pyStrip(value).replace(/=+$/, '');
    if (!values.has(stripped)) values.set(stripped, replacement);
  }
  for (const [value, replacement] of [...values]) for (const word of pySplit(value)) if (length(word) >= 16 && !values.has(word)) values.set(word, replacement);
  const forms = new Map<string, string>();
  for (const [value, replacement] of values) {
    if (length(value) < 6) continue;
    for (const part of [value, ...base64Cores(value)]) for (const form of spellings(part)) if (form && !forms.has(form)) forms.set(form, replacement);
  }
  return [...forms].map(([form, replacement]) => ({ form, replacement })).sort((a, b) => length(b.form) - length(a.form));
}

/** safe_client._without: each needle replaced in turn; `cutOff` also drops the start of one at the end of a text that was cut. */
export function without(text: string, found: readonly Needle[], cutOff = false): string {
  let out = text;
  for (const { form, replacement } of found) if (out.includes(form)) out = out.split(form).join(replacement);
  if (cutOff) {
    let longest = 0;
    for (const { form } of found) {
      const formChars = chars(form);
      for (let n = 4; n < formChars.length; n++) if (out.endsWith(formChars.slice(0, n).join(''))) longest = Math.max(longest, n);
    }
    if (longest) out = chars(out).slice(0, -longest).join('');
  }
  return out;
}

/** A needle as UTF-8 bytes, which is how a secret stands in an answer of any text encoding that keeps ASCII. */
export interface ByteNeedle {
  form: Buffer;
  replacement: Buffer;
}

export const byteNeedles = (found: readonly Needle[]): ByteNeedle[] =>
  found.map(({ form, replacement }) => ({ form: Buffer.from(form, 'utf8'), replacement: Buffer.from(replacement, 'utf8') }));

function replaceAll(bytes: Buffer, { form, replacement }: ByteNeedle): Buffer {
  let at = bytes.indexOf(form);
  if (at < 0) return bytes;
  const parts: Buffer[] = [];
  let from = 0;
  while (at >= 0) {
    parts.push(bytes.subarray(from, at), replacement);
    from = at + form.length;
    at = bytes.indexOf(form, from);
  }
  parts.push(bytes.subarray(from));
  return Buffer.concat(parts);
}

/** `without` on bytes: the answer's other bytes stay exactly as they came, whatever their encoding. */
export function withoutBytes(bytes: Buffer, found: readonly ByteNeedle[], cutOff = false): Buffer {
  let out = bytes;
  for (const needle of found) out = replaceAll(out, needle);
  if (cutOff) {
    let longest = 0;
    for (const { form } of found) {
      for (let n = 4; n < form.length; n++) if (out.length >= n && out.subarray(out.length - n).equals(form.subarray(0, n))) longest = Math.max(longest, n);
    }
    if (longest) out = out.subarray(0, out.length - longest);
  }
  return out;
}

/** safe_client.redact with each secret's own replacement. */
export function redact(text: string, secrets: readonly { value: string; replacement: string }[], cutOff = false): string {
  return without(text, needles(secrets), cutOff);
}
