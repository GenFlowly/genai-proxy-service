import crypto from 'crypto';
import { EmbeddingModel, normalize } from './types';

export const FAKE_MODEL_ID = 'fake-hash-64';

/**
 * A model for tests: each word hashes to a fixed direction, a text is the sum of its words'
 * directions, normalised. Deterministic, loads in no time, and texts that share words are close.
 */
export function fakeModel(dims = 64, id = FAKE_MODEL_ID): EmbeddingModel {
  const directions = new Map<string, Float32Array>();
  const direction = (word: string): Float32Array => {
    let vector = directions.get(word);
    if (vector) return vector;
    vector = new Float32Array(dims);
    const seed = crypto.createHash('sha256').update(word).digest();
    for (let i = 0; i < dims; i++) vector[i] = (seed[i % seed.length] / 255) * 2 - 1;
    directions.set(word, vector);
    return vector;
  };
  return {
    id,
    dims,
    maxTokens: 512,
    documentPrefix: '',
    queryPrefix: '',
    async embed(texts) {
      return texts.map((text) => {
        const out = new Float32Array(dims);
        for (const word of text.toLowerCase().match(/[a-z0-9_]+/g) ?? []) {
          const d = direction(word);
          for (let i = 0; i < dims; i++) out[i] += d[i];
        }
        return normalize(out);
      });
    },
    async close() {},
  };
}
