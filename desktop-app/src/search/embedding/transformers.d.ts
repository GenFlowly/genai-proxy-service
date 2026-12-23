/**
 * The part of Transformers.js the embedding adapter uses. The package publishes its types behind
 * an exports map that this build's module resolution doesn't read, so they are declared here.
 */
declare module '@huggingface/transformers' {
  export const env: {
    allowRemoteModels: boolean;
    allowLocalModels: boolean;
    localModelPath: string;
    useFSCache: boolean;
    cacheDir: string;
  };

  export interface Tensor {
    dims: number[];
    data: Float32Array | Float64Array | Int32Array | BigInt64Array;
    normalize(p?: number, dim?: number): Tensor;
    tolist(): number[][];
  }

  export interface TokenizerOutput {
    input_ids: Tensor;
    attention_mask: Tensor;
  }

  export interface PreTrainedTokenizer {
    (texts: string[], options?: { padding?: boolean; truncation?: boolean; max_length?: number }): Promise<TokenizerOutput>;
  }

  export interface PreTrainedModel {
    (inputs: TokenizerOutput): Promise<Record<string, Tensor>>;
    dispose(): Promise<void>;
  }

  export interface FromPretrainedOptions {
    local_files_only?: boolean;
    dtype?: string;
    device?: string;
    revision?: string;
  }

  export const AutoTokenizer: { from_pretrained(model: string, options?: FromPretrainedOptions): Promise<PreTrainedTokenizer> };
  export const AutoModel: { from_pretrained(model: string, options?: FromPretrainedOptions): Promise<PreTrainedModel> };
}
