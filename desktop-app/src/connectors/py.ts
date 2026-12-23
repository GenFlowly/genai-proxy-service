/**
 * Values as the cloud's Python holds them once `json.loads` or `yaml.safe_load` has read a
 * document, and the few Python behaviours the connector ports lean on, so that the same input
 * gives the same output here and in retrieval-server. An int is a `bigint` and a float a
 * `number` (Python prints `1.0` and `1` differently); a mapping is a `Map`, which keeps
 * insertion order for every key, where a plain object would move integer-like keys first.
 */

export class PyDate {
  /** `text` is Python's `str()` of the date or datetime. */
  constructor(readonly text: string) {}
}

export class PyBytes {
  constructor(readonly bytes: Uint8Array) {}
}

export type PyValue = null | boolean | string | bigint | number | PyValue[] | PyDict | PyDate | PyBytes;
export type PyDict = Map<PyValue, PyValue>;

/** Where Python would raise (an AttributeError, a TypeError...): the caller decides what that means. */
export class PyError extends Error {}

export const isDict = (value: unknown): value is PyDict => value instanceof Map;

/** `isinstance(value, (str, int, float))`: a bool is an int in Python. */
export const isScalar = (value: unknown): boolean =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint' || typeof value === 'boolean';

export function truthy(value: PyValue | undefined): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.length > 0;
  if (typeof value === 'bigint') return value !== 0n;
  if (typeof value === 'number') return value !== 0;
  if (Array.isArray(value)) return value.length > 0;
  if (value instanceof Map) return value.size > 0;
  if (value instanceof PyBytes) return value.bytes.length > 0;
  return true;
}

/** `a or b`. */
export const or = (a: PyValue | undefined, b: PyValue): PyValue => (truthy(a) ? (a as PyValue) : b);

/** `d.get(key, fallback)`. */
export const get = (d: PyDict, key: string, fallback: PyValue = null): PyValue => (d.has(key) ? (d.get(key) as PyValue) : fallback);

export function typeName(value: PyValue | undefined): string {
  if (value === null || value === undefined) return 'NoneType';
  if (typeof value === 'boolean') return 'bool';
  if (typeof value === 'string') return 'str';
  if (typeof value === 'bigint') return 'int';
  if (typeof value === 'number') return 'float';
  if (Array.isArray(value)) return 'list';
  if (value instanceof Map) return 'dict';
  if (value instanceof PyBytes) return 'bytes';
  return value.text.includes(' ') ? 'datetime' : 'date';
}

/** Python's whitespace (`str.isspace`, and `\s` in a str pattern), as a character-class body. */
export const PY_SPACE = '\\t\\n\\x0b\\x0c\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const PY_SPACE_CHARS = new RegExp(`[${PY_SPACE}]`);
const PY_SPACE_RUN = new RegExp(`[${PY_SPACE}]+`, 'g');

function stripSet(text: string, chars: string | undefined, left: boolean, right: boolean): string {
  const strips = (c: string) => (chars === undefined ? PY_SPACE_CHARS.test(c) : chars.includes(c));
  const points = Array.from(text);
  let start = 0;
  let end = points.length;
  if (left) while (start < end && strips(points[start])) start++;
  if (right) while (end > start && strips(points[end - 1])) end--;
  return points.slice(start, end).join('');
}

function needStr(value: PyValue | undefined, method: string): string {
  if (typeof value !== 'string') throw new PyError(`'${typeName(value)}' object has no attribute '${method}'`);
  return value;
}

/** `value.strip(chars)`: raises, as Python does, when `value` is not a str. */
export const strip = (value: PyValue | undefined, chars?: string): string => stripSet(needStr(value, 'strip'), chars, true, true);
export const rstrip = (value: PyValue | undefined, chars?: string): string => stripSet(needStr(value, 'rstrip'), chars, false, true);
export const lstrip = (value: PyValue | undefined, chars?: string): string => stripSet(needStr(value, 'lstrip'), chars, true, false);

/** `re.sub(r"\s+", " ", text)`. */
export const collapseSpace = (text: string): string => text.replace(PY_SPACE_RUN, ' ');

/** `len(text)`: code points, not UTF-16 units. */
export const len = (text: string): number => Array.from(text).length;

/** `text[:end]` by code points. */
export function head(text: string, end: number): string {
  if (text.length <= end) return text;
  let out = '';
  let n = 0;
  for (const c of text) {
    if (n++ >= end) break;
    out += c;
  }
  return out;
}

/** Python's comparison of two strs: by code point. */
export function compareStr(a: string, b: string): number {
  const x = Array.from(a);
  const y = Array.from(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i].codePointAt(0)! - y[i].codePointAt(0)!;
    if (d) return d;
  }
  return x.length - y.length;
}

/** `list(value)`: a dict gives its keys and a str its characters, as Python's do. */
export function list(value: PyValue): PyValue[] {
  if (Array.isArray(value)) return [...value];
  if (value instanceof Map) return [...value.keys()];
  if (typeof value === 'string') return Array.from(value);
  if (value instanceof PyBytes) return [...value.bytes].map((b) => BigInt(b));
  throw new PyError(`'${typeName(value)}' object is not iterable`);
}

const unhashable = (value: PyValue) => Array.isArray(value) || value instanceof Map;

/** `set(value)`, for asking whether a str is in it. */
export function set(value: PyValue): Set<PyValue> {
  const items = list(value);
  for (const item of items) if (unhashable(item)) throw new PyError(`unhashable type: '${typeName(item)}'`);
  return new Set(items);
}

/** `value in values` for a tuple of strs (== comparison, never hashing). */
export const among = (value: PyValue, values: readonly string[]): boolean => typeof value === 'string' && values.includes(value);

/** `value in some_set_of_strs`: hashing an unhashable value raises. */
export function inStrSet(value: PyValue, values: ReadonlySet<string>): boolean {
  if (unhashable(value)) throw new PyError(`unhashable type: '${typeName(value)}'`);
  return typeof value === 'string' && values.has(value);
}

/** `repr(float)`: the shortest digits that read back, in Python's layout (`1e+16`, `1.5e-07`, `10.0`). */
export function floatRepr(x: number): string {
  if (Number.isNaN(x)) return 'nan';
  if (x === Infinity) return 'inf';
  if (x === -Infinity) return '-inf';
  if (x === 0) return Object.is(x, -0) ? '-0.0' : '0.0';
  const shortest = String(Math.abs(x));
  const e = shortest.indexOf('e');
  const mantissa = e < 0 ? shortest : shortest.slice(0, e);
  const exponent = e < 0 ? 0 : Number(shortest.slice(e + 1));
  const [whole, fraction = ''] = mantissa.split('.');
  let digits = whole + fraction;
  let point = whole.length + exponent;
  while (digits.length > 1 && digits[0] === '0') {
    digits = digits.slice(1);
    point--;
  }
  digits = digits.replace(/0+$/, '') || '0';
  const sign = x < 0 ? '-' : '';
  if (point > -4 && point <= 16) {
    if (point <= 0) return `${sign}0.${'0'.repeat(-point)}${digits}`;
    if (point >= digits.length) return `${sign}${digits}${'0'.repeat(point - digits.length)}.0`;
    return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
  }
  const power = point - 1;
  const m = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
  return `${sign}${m}e${power < 0 ? '-' : '+'}${String(Math.abs(power)).padStart(2, '0')}`;
}

const NOT_PRINTABLE = /[\p{C}\p{Z}]/u;

function strRepr(text: string): string {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
  let out = quote;
  for (const c of text) {
    const code = c.codePointAt(0)!;
    if (c === quote || c === '\\') out += `\\${c}`;
    else if (c === '\t') out += '\\t';
    else if (c === '\n') out += '\\n';
    else if (c === '\r') out += '\\r';
    else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, '0')}`;
    else if (code < 0x7f || c === ' ' || !NOT_PRINTABLE.test(c)) out += c;
    else if (code <= 0xff) out += `\\x${code.toString(16).padStart(2, '0')}`;
    else if (code <= 0xffff) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += `\\U${code.toString(16).padStart(8, '0')}`;
  }
  return out + quote;
}

/** `repr(value)`. */
export function repr(value: PyValue): string {
  if (typeof value === 'string') return strRepr(value);
  if (Array.isArray(value)) return `[${value.map(repr).join(', ')}]`;
  if (value instanceof Map) return `{${[...value].map(([k, v]) => `${repr(k)}: ${repr(v)}`).join(', ')}}`;
  if (value instanceof PyBytes) return `b${strRepr(String.fromCharCode(...value.bytes))}`;
  if (value instanceof PyDate) return `datetime(${value.text})`;
  return str(value);
}

/** `str(value)`. */
export function str(value: PyValue): string {
  if (value === null) return 'None';
  if (typeof value === 'boolean') return value ? 'True' : 'False';
  if (typeof value === 'string') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') return floatRepr(value);
  if (value instanceof PyDate) return value.text;
  return repr(value);
}

/**
 * A value from JavaScript (a tool call's arguments, say) as Python would hold it after reading
 * the same JSON: a whole number is an int, any other number a float.
 */
export function fromJs(value: unknown): PyValue {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean' || typeof value === 'string' || typeof value === 'bigint') return value;
  if (typeof value === 'number') return Number.isInteger(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER ? BigInt(value) : value;
  if (Array.isArray(value)) return value.map(fromJs);
  if (value instanceof Map || value instanceof PyDate || value instanceof PyBytes) return value as PyValue;
  if (typeof value === 'object') return new Map(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, fromJs(v)]));
  return String(value);
}

/** A plain object whose own keys are exactly `entries`' (even `__proto__`), for JSON output. */
export function objectOf(entries: Iterable<[string, unknown]>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of entries) Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
  return out;
}

/** A Python value as JSON-ready JavaScript, for a response body: NaN and the infinities become null, as pydantic writes them. */
export function toJs(value: PyValue): unknown {
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'number' && !Number.isFinite(value)) return null;
  if (Array.isArray(value)) return value.map(toJs);
  if (value instanceof Map) return objectOf([...value].map(([k, v]) => [str(k), toJs(v)]));
  if (value instanceof PyDate) return value.text;
  if (value instanceof PyBytes) return repr(value);
  return value;
}

/** Python's `int(text)` for a str, or null where it would raise. */
export function parseInt10(text: string): bigint | null {
  const t = stripSet(text, undefined, true, true);
  const m = /^([+-]?)([0-9](?:_?[0-9])*)$/.exec(t);
  if (!m) return null;
  const n = BigInt(m[2].replace(/_/g, ''));
  return m[1] === '-' ? -n : n;
}
