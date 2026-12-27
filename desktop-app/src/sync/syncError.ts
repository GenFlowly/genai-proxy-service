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
