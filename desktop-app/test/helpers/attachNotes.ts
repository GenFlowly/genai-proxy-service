import fs from 'fs';
import os from 'os';
import path from 'path';
import { ATTACH_NOTE_FILE, AttachNotes } from '../../src/sync/attach';

/** The note of an attach under way, in a throwaway profile. */
export const attachNotes = (dir = fs.mkdtempSync(path.join(os.tmpdir(), 'attach-note-'))): AttachNotes => new AttachNotes(path.join(dir, ATTACH_NOTE_FILE));
