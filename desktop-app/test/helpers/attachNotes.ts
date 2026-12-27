import fs from 'fs';
import os from 'os';
import path from 'path';
import type { FoundKey, NotedKey } from '../../src/runner/secrets';
import { ATTACH_NOTE_FILE, AttachNotes } from '../../src/sync/attach';

/** The note of an attach under way, in a throwaway profile. */
export const attachNotes = (dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attach-note-'))): AttachNotes => new AttachNotes(path.join(dir, ATTACH_NOTE_FILE));

/** The keys "Sync this Mac" found, as it notes them: those `replace` names were confirmed. */
export const noted = (found: Record<string, FoundKey>, replace: (name: string) => boolean = () => false): Record<string, NotedKey> =>
  Object.fromEntries(Object.entries(found).map(([name, key]) => [name, { ...key, replace: replace(name) }]));
