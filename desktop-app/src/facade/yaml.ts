/**
 * The YAML an agent spec is written in: block mappings and sequences, flow mappings and
 * sequences, quoted and plain scalars, `|` and `>` block scalars, comments. Scalars resolve as
 * the YAML 1.2 core schema does (only true/false are booleans), so a spec reads to the same JSON
 * as the proxy's reader gives it. Anchors, aliases and merge keys are refused, as the proxy
 * refuses them. Every key and list item remembers the line it starts on (1-based).
 */

export type YamlValue = null | boolean | number | string | YamlValue[] | { [key: string]: YamlValue };

export type YamlErrorCode = 'AGENT_SPEC_NOT_YAML' | 'AGENT_SPEC_EMPTY' | 'AGENT_SPEC_ANCHORS_UNSUPPORTED' | 'AGENT_SPEC_KEY_TWICE' | 'AGENT_SPEC_MERGE_KEYS_UNSUPPORTED';

export class YamlError extends Error {
  constructor(readonly code: YamlErrorCode, readonly line: number | null, readonly params: Record<string, string> = {}, readonly detail?: string) {
    super(detail ? `${code}: ${detail}` : code);
  }
}

export interface ParsedYaml {
  root: YamlValue;
  /** The line a key or list item starts on, by its path (keys and indexes from the root). */
  lineOf(path: (string | number)[]): number | null;
}

interface Line {
  number: number;
  indent: number;
  /** The line without its indentation and comment. */
  text: string;
  /** The line as written, for block scalars. */
  raw: string;
}

const pathKey = (path: (string | number)[]) => JSON.stringify(path);

/** Cuts a ` #comment` off a line, leaving quotes alone. */
function stripComment(text: string): string {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\' && quote === '"') i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '#' && (i === 0 || text[i - 1] === ' ' || text[i - 1] === '\t')) return text.slice(0, i).trimEnd();
  }
  return text.trimEnd();
}

/** Where `:` ends a plain or quoted key on a mapping line; -1 when the line is no `key: value`. */
function keyEnd(text: string): number {
  if (text.startsWith('"') || text.startsWith("'")) {
    const close = closingQuote(text, 0);
    if (close < 0) return -1;
    const after = text.slice(close + 1).match(/^\s*:(\s|$)/);
    return after ? close + 1 + after[0].indexOf(':') : -1;
  }
  if (text.startsWith('{') || text.startsWith('[') || text.startsWith('-') && (text.length === 1 || text[1] === ' ')) return -1;
  const match = text.match(/^[^:]*?:(\s|$)/);
  if (!match) return -1;
  return match[0].length - (match[1] ? 1 : 0) - 1;
}

/** The index of the quote that closes the one at `start`, or -1. */
function closingQuote(text: string, start: number): number {
  const quote = text[start];
  for (let i = start + 1; i < text.length; i++) {
    if (quote === '"' && text[i] === '\\') { i++; continue; }
    if (text[i] === quote) {
      if (quote === "'" && text[i + 1] === "'") { i++; continue; }
      return i;
    }
  }
  return -1;
}

function unquote(text: string, line: number): string {
  if (text.startsWith("'")) return text.slice(1, -1).replace(/''/g, "'");
  try {
    return JSON.parse(text.replace(/\t/g, '\\t')) as string;
  } catch {
    throw new YamlError('AGENT_SPEC_NOT_YAML', line, {}, `bad quoted string ${text}`);
  }
}

const INT = /^[-+]?[0-9]+$/;
const HEX = /^0x[0-9a-fA-F]+$/;
const OCT = /^0o[0-7]+$/;
const FLOAT = /^[-+]?(\.[0-9]+|[0-9]+(\.[0-9]*)?)([eE][-+]?[0-9]+)?$/;

/** A plain scalar as the core schema reads it. */
export function resolveScalar(text: string): YamlValue {
  const t = text.trim();
  if (t === '' || t === '~' || t === 'null' || t === 'Null' || t === 'NULL') return null;
  if (t === 'true' || t === 'True' || t === 'TRUE') return true;
  if (t === 'false' || t === 'False' || t === 'FALSE') return false;
  if (INT.test(t)) return Number.parseInt(t, 10);
  if (HEX.test(t)) return Number.parseInt(t.slice(2), 16);
  if (OCT.test(t)) return Number.parseInt(t.slice(2), 8);
  if (FLOAT.test(t)) return Number.parseFloat(t);
  return t;
}

class Parser {
  private readonly lines: Line[] = [];
  private at = 0;
  readonly lineMap = new Map<string, number>();

  constructor(text: string) {
    text.split(/\r?\n/).forEach((raw, i) => {
      const stripped = stripComment(raw.replace(/\t/g, '    '));
      if (!stripped.trim()) return;
      const indent = stripped.length - stripped.trimStart().length;
      this.lines.push({ number: i + 1, indent, text: stripped.trimStart(), raw });
    });
  }

  get empty(): boolean {
    return this.lines.length === 0;
  }

  private get line(): Line | null {
    return this.lines[this.at] ?? null;
  }

  parseDocument(): YamlValue {
    const first = this.line!;
    if (first.text.startsWith('---')) this.at++;
    const value = this.parseNode(0, []);
    const rest = this.line;
    if (rest && !rest.text.startsWith('...')) throw new YamlError('AGENT_SPEC_NOT_YAML', rest.number, {}, `unexpected text ${JSON.stringify(rest.text)}`);
    return value;
  }

  /** The node whose lines are indented at least `minIndent`, or null when the next line is shallower. */
  private parseNode(minIndent: number, path: (string | number)[]): YamlValue {
    const line = this.line;
    if (!line || line.indent < minIndent) return null;
    if (isSequenceItem(line.text)) return this.parseSequence(line.indent, path);
    if (keyEnd(line.text) >= 0) return this.parseMapping(line.indent, path);
    this.at++;
    return this.parseInline(line.text, line, path);
  }

  private parseMapping(indent: number, path: (string | number)[]): { [key: string]: YamlValue } {
    const out: { [key: string]: YamlValue } = {};
    while (this.line && this.line.indent === indent && !isSequenceItem(this.line.text)) {
      const line = this.line;
      const end = keyEnd(line.text);
      if (end < 0) throw new YamlError('AGENT_SPEC_NOT_YAML', line.number, {}, `expected a key: value, got ${JSON.stringify(line.text)}`);
      const rawKey = line.text.slice(0, end).trim();
      if (rawKey === '<<') throw new YamlError('AGENT_SPEC_MERGE_KEYS_UNSUPPORTED', line.number);
      const key = rawKey.startsWith('"') || rawKey.startsWith("'") ? unquote(rawKey, line.number) : rawKey;
      if (key in out) throw new YamlError('AGENT_SPEC_KEY_TWICE', line.number, { key });
      const keyPath = [...path, key];
      this.lineMap.set(pathKey(keyPath), line.number);
      const rest = line.text.slice(end + 1).trim();
      this.at++;
      if (rest === '') {
        const next = this.line;
        out[key] = next && (next.indent > indent || (next.indent === indent && isSequenceItem(next.text))) ? this.parseNode(next.indent, keyPath) : null;
      } else {
        out[key] = this.parseInline(rest, line, keyPath, indent);
      }
    }
    return out;
  }

  private parseSequence(indent: number, path: (string | number)[]): YamlValue[] {
    const out: YamlValue[] = [];
    while (this.line && this.line.indent === indent && isSequenceItem(this.line.text)) {
      const line = this.line;
      const itemPath = [...path, out.length];
      this.lineMap.set(pathKey(itemPath), line.number);
      const rest = line.text.slice(1).trim();
      if (rest === '') {
        this.at++;
        const next = this.line;
        out.push(next && next.indent > indent ? this.parseNode(next.indent, itemPath) : null);
      } else if (isSequenceItem(rest) || keyEnd(rest) >= 0) {
        const offset = line.text.length - rest.length;
        this.lines[this.at] = { ...line, indent: indent + offset, text: rest };
        out.push(this.parseNode(indent + offset, itemPath));
      } else {
        this.at++;
        out.push(this.parseInline(rest, line, itemPath, indent));
      }
    }
    return out;
  }

  /** A value written after its key or dash: a flow collection, a block scalar, or a scalar. */
  private parseInline(text: string, line: Line, path: (string | number)[], parentIndent = -1): YamlValue {
    if (text.startsWith('&') || text.startsWith('*')) throw new YamlError('AGENT_SPEC_ANCHORS_UNSUPPORTED', line.number);
    if (text.startsWith('!')) throw new YamlError('AGENT_SPEC_NOT_YAML', line.number, {}, 'tags are not supported');
    if (text.startsWith('|') || text.startsWith('>')) return this.blockScalar(text, parentIndent);
    if (text.startsWith('{') || text.startsWith('[')) {
      let flow = text;
      while (!balanced(flow) && this.line) {
        flow += ' ' + this.line.text;
        this.at++;
      }
      const reader = new FlowReader(flow, line.number, this.lineMap);
      const value = reader.read(path);
      reader.end();
      return value;
    }
    if (text.startsWith('"') || text.startsWith("'")) {
      const close = closingQuote(text, 0);
      if (close < 0 || text.slice(close + 1).trim() !== '') throw new YamlError('AGENT_SPEC_NOT_YAML', line.number, {}, `bad quoted string ${text}`);
      return unquote(text, line.number);
    }
    return resolveScalar(text);
  }

  private blockScalar(header: string, parentIndent: number): string {
    const literal = header[0] === '|';
    const chomp = header.includes('-') ? 'strip' : header.includes('+') ? 'keep' : 'clip';
    const collected: string[] = [];
    let blockIndent: number | null = null;
    while (this.line && this.line.indent > parentIndent) {
      const raw = this.line.raw.replace(/\t/g, '    ');
      if (blockIndent === null) blockIndent = raw.length - raw.trimStart().length;
      collected.push(raw.slice(Math.min(blockIndent, raw.length - raw.trimStart().length)));
      this.at++;
    }
    const body = literal ? collected.join('\n') : collected.join(' ').replace(/ +/g, ' ');
    return chomp === 'strip' ? body : `${body}\n`;
  }
}

const isSequenceItem = (text: string) => text === '-' || text.startsWith('- ');

/** Whether every `{`/`[` outside quotes has closed. */
function balanced(text: string): boolean {
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\' && quote === '"') i++;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") quote = c;
    else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') depth--;
  }
  return depth <= 0 && quote === null;
}

/** Reads a flow collection (`{ a: b, c: [1, 2] }`) from one line of text. */
class FlowReader {
  private i = 0;

  constructor(private readonly text: string, private readonly line: number, private readonly lineMap: Map<string, number>) {}

  private fail(detail: string): never {
    throw new YamlError('AGENT_SPEC_NOT_YAML', this.line, {}, detail);
  }

  private skip(): void {
    while (this.i < this.text.length && /\s/.test(this.text[this.i])) this.i++;
  }

  end(): void {
    this.skip();
    if (this.i < this.text.length) this.fail(`unexpected ${JSON.stringify(this.text.slice(this.i))}`);
  }

  read(path: (string | number)[]): YamlValue {
    this.skip();
    const c = this.text[this.i];
    if (c === '{') return this.mapping(path);
    if (c === '[') return this.sequence(path);
    if (c === '&' || c === '*') throw new YamlError('AGENT_SPEC_ANCHORS_UNSUPPORTED', this.line);
    if (c === '"' || c === "'") {
      const close = closingQuote(this.text, this.i);
      if (close < 0) this.fail('unterminated quote');
      const quoted = this.text.slice(this.i, close + 1);
      this.i = close + 1;
      return unquote(quoted, this.line);
    }
    const start = this.i;
    while (this.i < this.text.length && !/[,\]}]/.test(this.text[this.i])) this.i++;
    return resolveScalar(this.text.slice(start, this.i));
  }

  private mapping(path: (string | number)[]): { [key: string]: YamlValue } {
    this.i++;
    const out: { [key: string]: YamlValue } = {};
    this.skip();
    if (this.text[this.i] === '}') { this.i++; return out; }
    for (;;) {
      this.skip();
      let key: string;
      const c = this.text[this.i];
      if (c === '"' || c === "'") {
        const close = closingQuote(this.text, this.i);
        if (close < 0) this.fail('unterminated quote');
        key = unquote(this.text.slice(this.i, close + 1), this.line);
        this.i = close + 1;
      } else {
        const start = this.i;
        while (this.i < this.text.length && this.text[this.i] !== ':' && !/[,}]/.test(this.text[this.i])) this.i++;
        key = this.text.slice(start, this.i).trim();
      }
      this.skip();
      let value: YamlValue = null;
      if (this.text[this.i] === ':') {
        this.i++;
        this.skip();
        value = /[,}]/.test(this.text[this.i] ?? '') ? null : this.read([...path, key]);
      }
      if (key in out) throw new YamlError('AGENT_SPEC_KEY_TWICE', this.line, { key });
      this.lineMap.set(pathKey([...path, key]), this.line);
      out[key] = value;
      this.skip();
      if (this.text[this.i] === ',') { this.i++; this.skip(); if (this.text[this.i] === '}') { this.i++; return out; } continue; }
      if (this.text[this.i] === '}') { this.i++; return out; }
      this.fail('expected , or } in a flow mapping');
    }
  }

  private sequence(path: (string | number)[]): YamlValue[] {
    this.i++;
    const out: YamlValue[] = [];
    this.skip();
    if (this.text[this.i] === ']') { this.i++; return out; }
    for (;;) {
      this.lineMap.set(pathKey([...path, out.length]), this.line);
      out.push(this.read([...path, out.length]));
      this.skip();
      if (this.text[this.i] === ',') { this.i++; this.skip(); if (this.text[this.i] === ']') { this.i++; return out; } continue; }
      if (this.text[this.i] === ']') { this.i++; return out; }
      this.fail('expected , or ] in a flow sequence');
    }
  }
}

export function parseYaml(text: string): ParsedYaml {
  const parser = new Parser(text);
  if (parser.empty) throw new YamlError('AGENT_SPEC_EMPTY', null);
  const root = parser.parseDocument();
  return { root, lineOf: (path) => parser.lineMap.get(pathKey(path)) ?? null };
}

const RESERVED = new Set(['', '~', 'null', 'Null', 'NULL', 'true', 'True', 'TRUE', 'false', 'False', 'FALSE']);
const PLAIN = /^[A-Za-z_][A-Za-z0-9_ .\-/()'{}]*$/;

/** A string as a YAML scalar: plain when it reads back as itself, else double-quoted. */
export function yamlString(value: string): string {
  const safe = PLAIN.test(value) && !RESERVED.has(value) && !value.includes(': ') && !value.includes(' #')
    && !value.endsWith(' ') && !value.startsWith('{') && resolveScalar(value) === value;
  return safe ? value : JSON.stringify(value);
}

function scalar(value: YamlValue): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return yamlString(value);
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : JSON.stringify(String(value));
  return String(value);
}

const isScalar = (value: YamlValue) => value === null || typeof value !== 'object';

/** Block YAML for a value, two spaces per level; empty collections as `{}` and `[]`. */
export function toYaml(value: YamlValue): string {
  const out: string[] = [];
  write(value, 0, out);
  return `${out.join('\n')}\n`;
}

function write(value: YamlValue, indent: number, out: string[], firstPrefix: string | null = null): void {
  const pad = ' '.repeat(indent);
  const lead = (first: boolean) => (first && firstPrefix !== null ? firstPrefix : pad);
  if (isScalar(value)) {
    out.push(`${lead(true)}${scalar(value)}`);
    return;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) { out.push(`${lead(true)}[]`); return; }
    value.forEach((item, i) => {
      if (isScalar(item)) out.push(`${lead(i === 0)}- ${scalar(item)}`);
      else if (Array.isArray(item) && item.length === 0) out.push(`${lead(i === 0)}- []`);
      else if (!Array.isArray(item) && Object.keys(item as object).length === 0) out.push(`${lead(i === 0)}- {}`);
      else write(item, indent + 2, out, `${lead(i === 0)}- `);
    });
    return;
  }
  const entries = Object.entries(value);
  if (entries.length === 0) { out.push(`${lead(true)}{}`); return; }
  entries.forEach(([key, item], i) => {
    const k = yamlString(key);
    if (isScalar(item)) out.push(`${lead(i === 0)}${k}: ${scalar(item)}`);
    else if (Array.isArray(item) && item.length === 0) out.push(`${lead(i === 0)}${k}: []`);
    else if (!Array.isArray(item) && Object.keys(item).length === 0) out.push(`${lead(i === 0)}${k}: {}`);
    else if (Array.isArray(item)) {
      out.push(`${lead(i === 0)}${k}:`);
      write(item, indent, out);
    } else {
      out.push(`${lead(i === 0)}${k}:`);
      write(item, indent + 2, out);
    }
  });
}
