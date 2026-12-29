import fs from 'fs';
import path from 'path';
import type { LogFields } from '../runner/log';

/** Where the engine reads the Build store copy at boot (genai-engine/hosts/mac/build_import.py). */
export const BUILD_IMPORT_DIR = 'import';
export const BUILD_IMPORT_FILE = 'build-store.sqlite';

export interface SnapshotSource {
  snapshotTo(file: string): void;
}

/**
 * Hands this Mac's Build store to the engine, once: the first launch makes `<dataDir>/import/` and
 * copies the store into it; the engine imports the copy into its own store and deletes it. The
 * folder stays, so no later launch copies again. Answers whether a copy was made.
 */
export function snapshotBuildStoreOnce(store: SnapshotSource, dataDir: string, log: (event: string, fields?: LogFields) => void): boolean {
  const dir = path.join(dataDir, BUILD_IMPORT_DIR);
  if (fs.existsSync(dir)) return false;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, BUILD_IMPORT_FILE);
  try {
    store.snapshotTo(file);
    fs.chmodSync(file, 0o600);
    log('build store handed to the engine', {});
    return true;
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    log('build store copy failed', { error: error instanceof Error ? error.message : String(error) });
    return false;
  }
}

/** Whether the engine has the store's rows: the folder was made, and the copy in it is gone. */
export function buildStoreImported(dataDir: string): boolean {
  const dir = path.join(dataDir, BUILD_IMPORT_DIR);
  return fs.existsSync(dir) && !fs.existsSync(path.join(dir, BUILD_IMPORT_FILE));
}
