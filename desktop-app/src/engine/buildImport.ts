import fs from 'fs';
import path from 'path';
import { describeError, LogFields } from '../runner/log';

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
    log('build store copy failed', { error: describeError(error) });
    return false;
  }
}

/** A copy the engine hasn't read yet goes, and the next launch makes one of the store as it is by then: an account whose rows leave the store must not come back with it. */
export function dropUnreadCopy(dataDir: string): void {
  const dir = path.join(dataDir, BUILD_IMPORT_DIR);
  if (fs.existsSync(path.join(dir, BUILD_IMPORT_FILE))) fs.rmSync(dir, { recursive: true, force: true });
}

/** Whether the engine has the store's rows: the folder was made, and the copy in it is gone. */
export function buildStoreImported(dataDir: string): boolean {
  const dir = path.join(dataDir, BUILD_IMPORT_DIR);
  return fs.existsSync(dir) && !fs.existsSync(path.join(dir, BUILD_IMPORT_FILE));
}
