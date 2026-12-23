/** What the search index knows about an embedding model, whichever runtime it runs on. */
export interface EmbeddingModelInfo {
  /** A stable name, also the suffix of the model's vectors table: letters, digits, dots and dashes. */
  id: string;
  dims: number;
  maxTokens: number;
  /** Put before a text that is indexed; empty when the model takes texts plain. */
  documentPrefix: string;
  /** Put before a query; empty when the model takes texts plain. */
  queryPrefix: string;
}

/** How one vector is made of a text's token vectors when the model's export doesn't pool itself: the first token, their mean, or the last token (Qwen3). */
export type Pooling = 'cls' | 'mean' | 'last';

/** A loaded embedding model: texts in, unit-length vectors out, in the same order. */
export interface EmbeddingModel extends EmbeddingModelInfo {
  embed(texts: string[]): Promise<Float32Array[]>;
  close(): Promise<void>;
}

/** Where an installed model's files are, and how it was installed. */
export interface InstalledModel extends EmbeddingModelInfo {
  pooling: Pooling;
  /** The folder holding the model's files and its manifest.json. */
  dir: string;
  origin: 'bundled' | 'downloaded' | 'builtin';
  /** The weights variant to load, as the manifest names them. */
  variant: string;
  license: string | null;
  /** The bytes of the files this variant loads; 0 for a built-in model. */
  sizeBytes: number;
}

/** A model's manifest.json, as scripts/models/fetch.mjs writes it. */
export interface ModelManifest {
  id: string;
  name?: string;
  /** The package's version, for a downloaded model: it changes when the files do. */
  version?: string;
  dims: number;
  maxTokens: number;
  license?: string;
  documentPrefix?: string;
  queryPrefix?: string;
  pooling?: Pooling;
  variants: Record<string, string>;
  files: { path: string; size: number; sha256: string }[];
}

/** A vector's bytes for a blob column, and back. */
export function vectorToBlob(vector: Float32Array): Uint8Array {
  return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);
}

export function blobToVector(blob: Uint8Array): Float32Array {
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer);
}

const f32 = new Float32Array(1);
const u32 = new Uint32Array(f32.buffer);

/** A float as IEEE 754 binary16 bits, rounded to nearest even; out of range becomes infinity. */
export function toHalf(value: number): number {
  f32[0] = value;
  const bits = u32[0];
  const sign = (bits >>> 16) & 0x8000;
  const exponent = ((bits >>> 23) & 0xff) - 127 + 15;
  const mantissa = bits & 0x7fffff;
  if (((bits >>> 23) & 0xff) === 0xff) return sign | 0x7c00 | (mantissa ? 0x200 : 0);
  if (exponent >= 31) return sign | 0x7c00;
  if (exponent <= 0) {
    if (exponent < -10) return sign;
    const shift = 14 - exponent;
    const full = mantissa | 0x800000;
    let half = full >>> shift;
    const rest = full & ((1 << shift) - 1);
    const midpoint = 1 << (shift - 1);
    if (rest > midpoint || (rest === midpoint && (half & 1))) half++;
    return sign | half;
  }
  let half = sign | (exponent << 10) | (mantissa >>> 13);
  const rest = mantissa & 0x1fff;
  if (rest > 0x1000 || (rest === 0x1000 && (half & 1))) half++;
  return half;
}

let halfTable: Float32Array | null = null;

/** Every binary16 value as a float, built once: 256 KB for a lookup instead of arithmetic per element. */
function halves(): Float32Array {
  if (halfTable) return halfTable;
  const table = new Float32Array(65536);
  for (let h = 0; h < 65536; h++) {
    const sign = h & 0x8000 ? -1 : 1;
    const exponent = (h >>> 10) & 0x1f;
    const mantissa = h & 0x3ff;
    table[h] = exponent === 0 ? sign * mantissa * 2 ** -24 : exponent === 31 ? (mantissa ? NaN : sign * Infinity) : sign * (1 + mantissa / 1024) * 2 ** (exponent - 15);
  }
  halfTable = table;
  return table;
}

export function fromHalf(half: number): number {
  return halves()[half & 0xffff];
}

/** A vector as binary16 bytes, half the size of its floats; unit vectors lose nothing a search notices. */
export function vectorToHalfBlob(vector: Float32Array): Uint8Array {
  const out = new Uint16Array(vector.length);
  for (let i = 0; i < vector.length; i++) out[i] = toHalf(vector[i]);
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

/** The floats of a binary16 blob, written into `into` at `offset` when given, else a new vector. */
export function halfBlobToVector(blob: Uint8Array, into?: Float32Array, offset = 0): Float32Array {
  const count = blob.byteLength >>> 1;
  const target = into ?? new Float32Array(count);
  const table = halves();
  const aligned = blob.byteOffset % 2 === 0 ? new Uint16Array(blob.buffer, blob.byteOffset, count) : new Uint16Array(blob.slice().buffer, 0, count);
  for (let i = 0; i < count; i++) target[offset + i] = table[aligned[i]];
  return target;
}

/** Scales a vector to unit length in place; a zero vector stays zero. */
export function normalize(vector: Float32Array): Float32Array {
  let sum = 0;
  for (let i = 0; i < vector.length; i++) sum += vector[i] * vector[i];
  const norm = Math.sqrt(sum);
  if (norm > 0) for (let i = 0; i < vector.length; i++) vector[i] /= norm;
  return vector;
}

export function dot(a: Float32Array, b: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}
