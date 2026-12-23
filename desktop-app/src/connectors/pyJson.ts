import { floatRepr, PyBytes, PyDate, PyError, PyValue, str } from './py';

/**
 * Python's `json.loads` and `json.dumps`, so a document reads and a tool result prints as it
 * does in the cloud: NaN and Infinity are accepted, an int keeps every digit, a float prints
 * as Python prints it (`10.0`), and non-ASCII is escaped unless asked not to be.
 */

export class JsonDecodeError extends Error {}

/** Python's C decoder recurses once per nested container and stops near the recursion limit. */
const MAX_DEPTH = 900;

const WS = new Set([' ', '\t', '\n', '\r']);
const DIGIT = /[0-9]/;
const ESCAPES: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

class Decoder {
  private i = 0;

  constructor(private readonly s: string) {}

  private fail(what: string): never {
    throw new JsonDecodeError(`${what}: char ${this.i}`);
  }

  private ws(): void {
    while (this.i < this.s.length && WS.has(this.s[this.i])) this.i++;
  }

  document(): PyValue {
    if (this.s.startsWith('\u{FEFF}')) this.fail('Unexpected UTF-8 BOM (decode using utf-8-sig)');
    this.ws();
    const value = this.value(0);
    this.ws();
    if (this.i !== this.s.length) this.fail('Extra data');
    return value;
  }

  private value(depth: number): PyValue {
    const s = this.s;
    const c = s[this.i];
    if (c === '"') return this.string();
    if (c === '{' || c === '[') {
      if (depth >= MAX_DEPTH) throw new PyError(`maximum recursion depth exceeded while decoding a JSON ${c === '{' ? 'object' : 'array'} from a unicode string`);
      return c === '{' ? this.object(depth + 1) : this.array(depth + 1);
    }
    if (s.startsWith('null', this.i)) { this.i += 4; return null; }
    if (s.startsWith('true', this.i)) { this.i += 4; return true; }
    if (s.startsWith('false', this.i)) { this.i += 5; return false; }
    if (s.startsWith('NaN', this.i)) { this.i += 3; return NaN; }
    if (s.startsWith('Infinity', this.i)) { this.i += 8; return Infinity; }
    if (s.startsWith('-Infinity', this.i)) { this.i += 9; return -Infinity; }
    return this.number();
  }

  private number(): PyValue {
    const s = this.s;
    const start = this.i;
    let i = this.i;
    if (s[i] === '-') i++;
    if (s[i] >= '1' && s[i] <= '9') {
      i++;
      while (DIGIT.test(s[i] ?? '')) i++;
    } else if (s[i] === '0') i++;
    else this.fail('Expecting value');
    let float = false;
    if (s[i] === '.' && DIGIT.test(s[i + 1] ?? '')) {
      float = true;
      i += 2;
      while (DIGIT.test(s[i] ?? '')) i++;
    }
    if (s[i] === 'e' || s[i] === 'E') {
      let j = i + 1;
      if (s[j] === '+' || s[j] === '-') j++;
      const digits = j;
      while (DIGIT.test(s[j] ?? '')) j++;
      if (j > digits) {
        float = true;
        i = j;
      }
    }
    this.i = i;
    const text = s.slice(start, i);
    return float ? Number(text) : BigInt(text);
  }

  private string(): string {
    const s = this.s;
    this.i++;
    let out = '';
    for (;;) {
      if (this.i >= s.length) this.fail('Unterminated string starting at');
      const c = s[this.i];
      if (c === '"') { this.i++; return out; }
      if (c < ' ') this.fail('Invalid control character at');
      if (c !== '\\') { out += c; this.i++; continue; }
      const e = s[this.i + 1];
      if (e === undefined) this.fail('Unterminated string starting at');
      if (e !== 'u') {
        if (!(e in ESCAPES)) this.fail('Invalid \\escape');
        out += ESCAPES[e];
        this.i += 2;
        continue;
      }
      const code = this.hex4(this.i + 2);
      this.i += 6;
      if (code >= 0xd800 && code <= 0xdbff && s[this.i] === '\\' && s[this.i + 1] === 'u') {
        const low = this.hex4(this.i + 2);
        if (low >= 0xdc00 && low <= 0xdfff) {
          out += String.fromCharCode(code, low);
          this.i += 6;
          continue;
        }
      }
      out += String.fromCharCode(code);
    }
  }

  private hex4(at: number): number {
    const h = this.s.slice(at, at + 4);
    if (!/^[0-9a-fA-F]{4}$/.test(h)) this.fail('Invalid \\uXXXX escape');
    return parseInt(h, 16);
  }

  private object(depth: number): Map<PyValue, PyValue> {
    const out = new Map<PyValue, PyValue>();
    this.i++;
    this.ws();
    if (this.s[this.i] === '}') { this.i++; return out; }
    for (;;) {
      if (this.s[this.i] !== '"') this.fail('Expecting property name enclosed in double quotes');
      const key = this.string();
      this.ws();
      if (this.s[this.i] !== ':') this.fail("Expecting ':' delimiter");
      this.i++;
      this.ws();
      out.set(key, this.value(depth));
      this.ws();
      if (this.s[this.i] === '}') { this.i++; return out; }
      if (this.s[this.i] !== ',') this.fail("Expecting ',' delimiter");
      this.i++;
      this.ws();
    }
  }

  private array(depth: number): PyValue[] {
    const out: PyValue[] = [];
    this.i++;
    this.ws();
    if (this.s[this.i] === ']') { this.i++; return out; }
    for (;;) {
      out.push(this.value(depth));
      this.ws();
      if (this.s[this.i] === ']') { this.i++; return out; }
      if (this.s[this.i] !== ',') this.fail("Expecting ',' delimiter");
      this.i++;
      this.ws();
    }
  }
}

/** `json.loads(text)`: a JsonDecodeError where Python raises one, a PyError where it raises another. */
export function loads(text: string): PyValue {
  return new Decoder(text).document();
}

export interface DumpOptions {
  /** Spaces per level, as `indent=2`; null for one line. */
  indent?: number | null;
  ensureAscii?: boolean;
  allowNan?: boolean;
  /** `(item_separator, key_separator)`; Python's default depends on `indent`. */
  separators?: [string, string];
}

const SHORT_ESCAPES: Record<string, string> = { '"': '\\"', '\\': '\\\\', '\n': '\\n', '\r': '\\r', '\t': '\\t', '\b': '\\b', '\f': '\\f' };
const hex4 = (n: number) => `\\u${n.toString(16).padStart(4, '0')}`;

function encodeString(text: string, ascii: boolean): string {
  let out = '"';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const code = text.charCodeAt(i);
    if (c in SHORT_ESCAPES) out += SHORT_ESCAPES[c];
    else if (code < 0x20) out += hex4(code);
    else if (ascii && code > 0x7e) out += hex4(code);
    else out += c;
  }
  return `${out}"`;
}

/** `json.dumps(value, ...)`; `default=str` for anything JSON has no form for. */
export function dumps(value: PyValue, options: DumpOptions = {}): string {
  const indent = options.indent ?? null;
  const ascii = options.ensureAscii ?? true;
  const allowNan = options.allowNan ?? true;
  const [itemSep, keySep] = options.separators ?? (indent === null ? [', ', ': '] : [',', ': ']);
  const seen = new Set<object>();

  const float = (x: number): string => {
    if (Number.isFinite(x)) return floatRepr(x);
    if (!allowNan) throw new PyError(`Out of range float values are not JSON compliant: ${floatRepr(x)}`);
    return Number.isNaN(x) ? 'NaN' : x > 0 ? 'Infinity' : '-Infinity';
  };
  const key = (k: PyValue): string => {
    if (typeof k === 'string') return k;
    if (typeof k === 'boolean') return k ? 'true' : 'false';
    if (k === null) return 'null';
    if (typeof k === 'bigint') return k.toString();
    if (typeof k === 'number') return float(k);
    throw new PyError(`keys must be str, int, float, bool or None, not ${k instanceof PyDate ? 'date' : 'object'}`);
  };

  const write = (v: PyValue, level: number): string => {
    if (v === null) return 'null';
    if (v === true) return 'true';
    if (v === false) return 'false';
    if (typeof v === 'string') return encodeString(v, ascii);
    if (typeof v === 'bigint') return v.toString();
    if (typeof v === 'number') return float(v);
    if (v instanceof PyDate || v instanceof PyBytes) return encodeString(str(v), ascii);
    if (seen.has(v)) throw new PyError('Circular reference detected');
    const entries: string[] = Array.isArray(v)
      ? v.map((item) => write(item, level + 1))
      : [...v].map(([k, item]) => `${encodeString(key(k), ascii)}${keySep}${write(item, level + 1)}`);
    const [open, close] = Array.isArray(v) ? ['[', ']'] : ['{', '}'];
    if (entries.length === 0) return open + close;
    seen.add(v);
    let out: string;
    if (indent === null) out = open + entries.join(itemSep) + close;
    else {
      const inner = `\n${' '.repeat(indent * (level + 1))}`;
      out = open + inner + entries.join(itemSep + inner) + `\n${' '.repeat(indent * level)}` + close;
    }
    seen.delete(v);
    return out;
  };

  return write(value, 0);
}
