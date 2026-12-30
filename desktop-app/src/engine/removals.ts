import fs from 'fs';
import path from 'path';

/** Where the engine finds, at its next start, the accounts whose data it still has to delete (genai-engine/hosts/mac/removals.py). */
export const REMOVALS_FILE = 'removals.json';

function noted(file: string): string[] {
  try {
    const named: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(named) ? named.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Notes that the engine deletes the account's data at its next start, before anything else. Only while no engine
 * runs or starts: one that had read the file already would leave the note to the start after, which would then
 * delete what the account has by that time.
 */
export function noteRemoval(dataDir: string, account: string): void {
  const file = path.join(dataDir, REMOVALS_FILE);
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${file}.new`, JSON.stringify([...new Set([...noted(file), account])]), { mode: 0o600, flush: true });
  fs.renameSync(`${file}.new`, file);
}
