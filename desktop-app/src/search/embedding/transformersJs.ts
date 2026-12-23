import path from 'path';
import { AutoModel, AutoTokenizer, env, PreTrainedModel, PreTrainedTokenizer, Tensor } from '@huggingface/transformers';
import { EmbeddingModel, InstalledModel, normalize, Pooling } from './types';

export interface TransformersJsOptions {
  /** The ONNX Runtime execution provider. CoreML compiles the graph for minutes and ran slower on test; the CPU is the default. */
  device?: 'cpu' | 'coreml';
  /** Texts per forward pass. */
  batchSize?: number;
  /** Tokens a text is cut to; the chunker aims at about this many. */
  maxLength?: number;
}

/** The manifest's weights variants as Transformers.js names its dtypes. */
const DTYPES: Record<string, string> = { int8: 'q8', fp32: 'fp32', fp16: 'fp16', q4: 'q4', q4f16: 'q4f16' };

export const DEFAULT_BATCH = 8;
export const DEFAULT_MAX_LENGTH = 512;

/** One vector per text from the model's outputs: its own pooled output when it has one, else pooled here. */
export function poolOutputs(outputs: Record<string, Tensor>, attentionMask: Tensor, pooling: Pooling): Float32Array[] {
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

function splitRows(tensor: Tensor): Float32Array[] {
  const [rows, dims] = tensor.dims;
  const data = tensor.data as Float32Array;
  const out: Float32Array[] = [];
  for (let r = 0; r < rows; r++) out.push(Float32Array.from(data.subarray(r * dims, (r + 1) * dims)));
  return out;
}

/**
 * An embedding model on Transformers.js over onnxruntime-node, loaded from the model's folder
 * only: remote models are off, and the folder is the one the registry found. Runs in the embed
 * worker, never in the main process.
 */
export async function loadTransformersJsModel(model: InstalledModel, options: TransformersJsOptions = {}): Promise<EmbeddingModel> {
  const dtype = DTYPES[model.variant];
  if (!dtype) throw new Error(`No Transformers.js dtype for the "${model.variant}" variant of ${model.id}.`);
  env.allowRemoteModels = false;
  env.allowLocalModels = true;
  env.useFSCache = false;
  env.localModelPath = path.dirname(model.dir);
  const name = path.basename(model.dir);
  const tokenizer: PreTrainedTokenizer = await AutoTokenizer.from_pretrained(name, { local_files_only: true });
  const runtime: PreTrainedModel = await AutoModel.from_pretrained(name, { local_files_only: true, dtype, device: options.device ?? 'cpu' });
  const batchSize = Math.max(1, options.batchSize ?? DEFAULT_BATCH);
  const maxLength = Math.min(model.maxTokens, options.maxLength ?? DEFAULT_MAX_LENGTH);
  return {
    id: model.id,
    dims: model.dims,
    maxTokens: model.maxTokens,
    documentPrefix: model.documentPrefix,
    queryPrefix: model.queryPrefix,
    async embed(texts) {
      const order = texts.map((text, i) => ({ text: text || ' ', i })).sort((a, b) => a.text.length - b.text.length);
      const out = new Array<Float32Array>(texts.length);
      for (let start = 0; start < order.length; start += batchSize) {
        const batch = order.slice(start, start + batchSize);
        const encoded = await tokenizer(batch.map((b) => b.text), { padding: true, truncation: true, max_length: maxLength });
        const vectors = poolOutputs(await runtime(encoded), encoded.attention_mask, model.pooling);
        batch.forEach((b, j) => {
          out[b.i] = vectors[j];
        });
      }
      return out;
    },
    async close() {
      await runtime.dispose();
    },
  };
}
