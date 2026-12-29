import fs from 'fs';
import path from 'path';

/** Chromium's folder in the profile for the pages' sessionStorage, where the page keeps the account's chat titles, projects and instructions while it is open. */
const SESSION_STORAGE = 'Session Storage';

/**
 * At a start, before Chromium opens the profile: what the pages of the last run kept for their session goes. The app
 * brings no page of an earlier run back, and Chromium would keep it for good, also that of an account whose data was
 * removed (UA-841). Returns why it couldn't be deleted; the next start tries again.
 */
export function endPageSessions(userDataDir: string): string | null {
  try {
    fs.rmSync(path.join(userDataDir, SESSION_STORAGE), { recursive: true, force: true });
    return null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? 'unknown';
  }
}
