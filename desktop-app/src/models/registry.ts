import fs from 'fs';
import path from 'path';
import type { InstalledModel, ModelManifest } from './types';

export interface ModelFolders {
  /** Folders holding one subfolder per model, each with a manifest.json: the bundled ones, then the downloaded ones. */
  bundledDir?: string | null;
  downloadedDir?: string | null;
  /** The weights variant to prefer when a manifest offers several. */
  preferredVariant?: string;
}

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

/** The embedding models this Mac has: the ones bundled with the app, then the ones downloaded into the user data folder. */
export function installedModels(folders: ModelFolders): InstalledModel[] {
  const variant = folders.preferredVariant ?? DEFAULT_VARIANT;
  return [...scan(folders.bundledDir, 'bundled', variant), ...scan(folders.downloadedDir, 'downloaded', variant)];
}
