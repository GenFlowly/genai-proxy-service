import fs from 'fs';
import path from 'path';
import type { EmbeddingModel, InstalledModel, ModelManifest } from './types';

/** Where the registry keeps which model is active: the search_settings table of the chunk index. */
export interface SettingsStore {
  setting(key: string): string | null;
  setSetting(key: string, value: string | null): void;
}

export interface ModelRegistryOptions {
  /** Folders holding one subfolder per model, each with a manifest.json: the bundled ones, then the downloaded ones. */
  bundledDir?: string | null;
  downloadedDir?: string | null;
  /** Models that need no files, such as the fake one in tests. */
  builtin?: EmbeddingModel[];
  /** The weights variant to prefer when a manifest offers several. */
  preferredVariant?: string;
}

export const ACTIVE_MODEL_KEY = 'activeModel';
export const DEFAULT_VARIANT = 'int8';

const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;

/** A manifest.json read and checked: null when it is not a model folder, or a file it lists is missing or the wrong size. */
export function readInstalled(dir: string, origin: InstalledModel['origin'], preferredVariant = DEFAULT_VARIANT): InstalledModel | null {
  const file = path.join(dir, 'manifest.json');
  let manifest: ModelManifest;
  try {
    manifest = JSON.parse(fs.readFileSync(file, 'utf8')) as ModelManifest;
  } catch {
    return null;
  }
  if (!manifest || typeof manifest.id !== 'string' || !MODEL_ID.test(manifest.id) || !Number.isInteger(manifest.dims) || !manifest.variants || !Array.isArray(manifest.files)) return null;
  const variant = manifest.variants[preferredVariant] ? preferredVariant : Object.keys(manifest.variants)[0];
  if (!variant) return null;
  const weights = manifest.variants[variant];
  const needed = manifest.files.filter((f) => !f.path.startsWith('onnx/') || f.path.startsWith(weights.replace(/\.onnx$/, '')));
  let sizeBytes = 0;
  for (const entry of needed) {
    const target = path.join(dir, entry.path);
    try {
      if (fs.statSync(target).size !== entry.size) return null;
    } catch {
      return null;
    }
    sizeBytes += entry.size;
  }
  return {
    id: manifest.id,
    dims: manifest.dims,
    maxTokens: manifest.maxTokens,
    documentPrefix: manifest.documentPrefix ?? '',
    queryPrefix: manifest.queryPrefix ?? '',
    pooling: manifest.pooling ?? 'cls',
    dir,
    origin,
    variant,
    license: manifest.license ?? null,
    sizeBytes,
  };
}

function scan(dir: string | null | undefined, origin: InstalledModel['origin'], preferredVariant: string): InstalledModel[] {
  if (!dir || !fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => readInstalled(path.join(dir, entry.name), origin, preferredVariant))
    .filter((model): model is InstalledModel => !!model)
    .sort((a, b) => a.id.localeCompare(b.id));
}

/**
 * The embedding models this Mac has: the ones bundled with the app, the ones downloaded into the
 * user data folder, and the built-in ones that need no files. One is active per index, kept in the
 * index's settings; the first bundled model is active until something else is chosen. Nothing
 * outside this folder names a model: the rest of the app asks the registry.
 */
export class ModelRegistry {
  constructor(private readonly settings: SettingsStore, private readonly options: ModelRegistryOptions = {}) {}

  installed(): InstalledModel[] {
    const variant = this.options.preferredVariant ?? DEFAULT_VARIANT;
    const builtin = (this.options.builtin ?? []).map<InstalledModel>((model) => ({
      id: model.id, dims: model.dims, maxTokens: model.maxTokens, documentPrefix: model.documentPrefix, queryPrefix: model.queryPrefix, pooling: 'cls', dir: '', origin: 'builtin', variant: 'builtin', license: null, sizeBytes: 0,
    }));
    return [...scan(this.options.bundledDir, 'bundled', variant), ...scan(this.options.downloadedDir, 'downloaded', variant), ...builtin];
  }

  find(id: string): InstalledModel | null {
    return this.installed().find((model) => model.id === id) ?? null;
  }

  /** The active model, or null when none is installed. */
  active(): InstalledModel | null {
    const installed = this.installed();
    const chosen = this.settings.setting(ACTIVE_MODEL_KEY);
    return installed.find((model) => model.id === chosen) ?? installed.find((model) => model.origin === 'bundled') ?? installed[0] ?? null;
  }

  /** Makes a model the active one; it must be installed. */
  setActive(id: string): InstalledModel {
    const model = this.find(id);
    if (!model) throw new Error(`No embedding model "${id}" is installed.`);
    this.settings.setSetting(ACTIVE_MODEL_KEY, id);
    return model;
  }

  /** A built-in model's implementation, when the model is one. */
  builtin(id: string): EmbeddingModel | null {
    return (this.options.builtin ?? []).find((model) => model.id === id) ?? null;
  }
}
