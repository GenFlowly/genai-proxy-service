import { normalize, Pooling } from './types';

/**
 * What pooling reads of a model's output tensor: its shape and its numbers. Transformers.js's
 * Tensor is one; the pooling never needs the runtime itself, so it stays out of this module and
 * the main process, and tests run it on any Mac, with or without the runtime's native binary.
 */
export interface PooledTensor {
  dims: number[];
  /** Float32 for the embeddings; the attention mask may come as int64 (bigint) from the runtime. */
  data: ArrayLike<number | bigint>;
}

/** One vector per text from the model's outputs: its own pooled output when it has one, else pooled here. */
export function poolOutputs(outputs: Record<string, PooledTensor>, attentionMask: PooledTensor, pooling: Pooling): Float32Array[] {
  const pooled = outputs.sentence_embedding;
  if (pooled) return splitRows(pooled).map(normalize);
  const hidden = outputs.last_hidden_state ?? outputs.token_embeddings;
  if (!hidden) throw new Error(`The model gives none of sentence_embedding, last_hidden_state or token_embeddings (it gives ${Object.keys(outputs).join(', ')}).`);
  const [batch, tokens, dims] = hidden.dims;
  const data = hidden.data as Float32Array;
  const mask = attentionMask.data;
  const out: Float32Array[] = [];
  for (let b = 0; b < batch; b++) {
    const vector = new Float32Array(dims);
    if (pooling === 'cls') {
      vector.set(data.subarray(b * tokens * dims, b * tokens * dims + dims));
    } else if (pooling === 'last') {
      let last = tokens - 1;
      while (last > 0 && !Number(mask[b * tokens + last])) last--;
      vector.set(data.subarray((b * tokens + last) * dims, (b * tokens + last + 1) * dims));
    } else {
      let count = 0;
      for (let t = 0; t < tokens; t++) {
        if (!Number(mask[b * tokens + t])) continue;
        count++;
        const at = (b * tokens + t) * dims;
        for (let d = 0; d < dims; d++) vector[d] += data[at + d];
      }
      if (count) for (let d = 0; d < dims; d++) vector[d] /= count;
    }
    out.push(normalize(vector));
  }
  return out;
}

function splitRows(tensor: PooledTensor): Float32Array[] {
  const [rows, dims] = tensor.dims;
  const data = tensor.data as Float32Array;
  const out: Float32Array[] = [];
  for (let r = 0; r < rows; r++) out.push(Float32Array.from(data.subarray(r * dims, (r + 1) * dims)));
  return out;
}
