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
