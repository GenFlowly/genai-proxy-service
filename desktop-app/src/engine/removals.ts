import fs from 'fs';
import path from 'path';
import { SyncError } from '../sync/syncError';

/** Where the engine finds, at its next start, the accounts whose data it still has to delete, and since when (genai-engine/hosts/mac/removals.py). */
export const REMOVALS_FILE = 'removals.json';

/** The page has a text for it. */
export const REMOVALS_UNREADABLE = 'REMOVALS_UNREADABLE';

/** The note's entries as they are. @throws REMOVALS_UNREADABLE when there is a note that can't be read: a new one would drop the accounts it names. */
function noted(file: string): unknown[] {
  try {
    const entries: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(entries)) return entries;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
  }
  throw new SyncError(REMOVALS_UNREADABLE);
}

/**
 * Notes that the engine deletes at its next start, before anything else, what the account has here by `at`. Only
 * while no engine runs or starts: one that had read the file already would leave the note to the start after.
 */
export function noteRemoval(dataDir: string, account: string, at = Date.now()): void {
  const file = path.join(dataDir, REMOVALS_FILE);
  const others = noted(file).filter((entry) => (entry as { account?: unknown } | null)?.account !== account);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${file}.new`, JSON.stringify([...others, { account, at }]), { mode: 0o600, flush: true });
  fs.renameSync(`${file}.new`, file);
}
