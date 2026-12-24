/** What the app knows about an embedding model; the engine sidecar runs it. */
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

/** Where an installed model's files are, and how it was installed. */
export interface InstalledModel extends EmbeddingModelInfo {
  pooling: Pooling;
  /** The folder holding the model's files and its manifest.json. */
  dir: string;
  origin: 'bundled' | 'downloaded';
  /** The weights variant to load, as the manifest names them. */
  variant: string;
  license: string | null;
  /** The bytes of the files this variant loads. */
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
