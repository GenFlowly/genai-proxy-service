/** The sync's own message codes; the apps translate them like every server message. */
export const SYNC_CODES = {
  UNREACHABLE: 'SYNC_UNREACHABLE',
  SERVER_ERROR: 'SYNC_SERVER_ERROR',
  UNAUTHORIZED: 'SYNC_UNAUTHORIZED',
  REFUSED: 'SYNC_REFUSED',
  UPDATE_REQUIRED: 'DESKTOP_UPDATE_REQUIRED',
} as const;

/** A failed run or call: the code the status shows, and whether a later try may work. */
export class SyncError extends Error {
  constructor(readonly code: string, readonly retry = true) {
    super(code);
  }
}

/** One without an answer that says so: what was asked for may have been done all the same. */
export class UnsureError extends SyncError {}

/** Why "Sync this Mac" stopped once the data may have moved: pressing it again ends it. The page has a text for it. */
export const ATTACH_CODES = {
  ATTACH_UNFINISHED: 'ATTACH_UNFINISHED',
} as const;

/** Why "Sync this Mac" was refused over keys; the page has a text for each. */
export const KEYS_REFUSED = {
  ATTACH_KEYS_UNREADABLE: 'ATTACH_KEYS_UNREADABLE',
  ATTACH_KEYS_CHANGED: 'ATTACH_KEYS_CHANGED',
} as const;

/** "Sync this Mac" refused over some of This Mac's keys, before anything changed. The page gets no more of an error than its message, so their names are in it, before the code. */
export class KeysRefused extends SyncError {
  constructor(code: keyof typeof KEYS_REFUSED, names: readonly string[]) {
    super(code);
    this.message = `${JSON.stringify({ keys: names.join(', ') })} ${code}`;
  }
}
