import type { InstalledModel } from './embedding/types';

/** What the main process sends the embed worker. */
export type ToEmbedWorker =
  | { type: 'load'; model: InstalledModel; device?: 'cpu' | 'coreml'; batchSize?: number }
  | { type: 'embed'; id: number; texts: string[] }
  | { type: 'close' };

/** What the embed worker sends back. Vectors travel as one Float32Array of rows × dims. */
export type FromEmbedWorker =
  | { type: 'loaded'; id: string; dims: number; maxTokens: number; documentPrefix: string; queryPrefix: string; loadMs: number }
  | { type: 'vectors'; id: number; dims: number; data: Float32Array }
  | { type: 'error'; id: number | null; message: string }
  | { type: 'closed' };

/** A message port as both Electron's utility process and Node's child process offer one. */
export interface EmbedWorkerPort {
  send(message: FromEmbedWorker): void;
  onMessage(listener: (message: ToEmbedWorker) => void): void;
}

/** A running embed worker as the client drives it. */
export interface EmbedWorkerHandle {
  send(message: ToEmbedWorker): void;
  onMessage(listener: (message: FromEmbedWorker) => void): void;
  onExit(listener: (code: number | null) => void): void;
  kill(): void;
}

/** Rows × dims as one array, for a message. */
export function packVectors(vectors: Float32Array[], dims: number): Float32Array {
  const out = new Float32Array(vectors.length * dims);
  vectors.forEach((vector, i) => out.set(vector, i * dims));
  return out;
}

/** The rows back out of a message's array, which JSON transport may have turned into an object of indexes. */
export function unpackVectors(data: Float32Array | Record<string, number> | number[], dims: number): Float32Array[] {
  const flat = data instanceof Float32Array ? data : Float32Array.from(Array.isArray(data) ? data : Object.values(data));
  const out: Float32Array[] = [];
  for (let at = 0; at + dims <= flat.length; at += dims) out.push(flat.slice(at, at + dims));
  return out;
}
