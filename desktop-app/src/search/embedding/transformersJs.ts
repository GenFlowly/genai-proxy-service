import path from 'path';
import { AutoModel, AutoTokenizer, env, PreTrainedModel, PreTrainedTokenizer } from '@huggingface/transformers';
import { poolOutputs } from './pooling';
import { EmbeddingModel, InstalledModel } from './types';

/** The pooling lives in ./pooling, which needs no runtime; the worker's callers keep importing it from here. */
export { poolOutputs } from './pooling';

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

/**
 * Texts per forward pass. Throughput is the same at any batch (~24 chunks/s for granite int8), but
 * peak memory is not: 0.28 GB at 1, 1.08 GB at 8, 3.3 GB at 32, and the runtime keeps it (I-9 rule 18).
 */
export const DEFAULT_BATCH = 2;
export const DEFAULT_MAX_LENGTH = 512;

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
