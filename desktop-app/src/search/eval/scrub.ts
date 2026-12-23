import os from 'os';

/** Anything that looks like a sign-in or a key, as the fixture scrubber knows them. */
const TOKEN_PATTERNS = [
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\beyJ[A-Za-z0-9_-]{30,}/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bgl(?:sa_|c_|pat-)[A-Za-z0-9_=-]{16,}/g,
  /\bxox[abeprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /(?<=\bBearer\s+)[A-Za-z0-9._~+/=-]{16,}/g,
  /(?<![0-9A-Za-z_])(?:[0-9a-fA-F]{32,39}|[0-9a-fA-F]{41,})(?![0-9A-Za-z_])/g,
  /(?<![A-Za-z0-9+_])(?=[A-Za-z0-9+]*\d)(?=[A-Za-z0-9+]*[a-z])(?=[A-Za-z0-9+]*[A-Z])[A-Za-z0-9+]{40,}={0,2}(?![A-Za-z0-9+=])/g,
];

const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const HOME_DIRS = /(?:\/Users|\/home)\/[^/\s'"`]+/g;

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Takes this Mac's home path, any home folder path, e-mail addresses and anything key-like out of a text. */
export function scrubText(text: string, home = os.homedir()): string {
  let out = text.replace(new RegExp(`${escape(home)}(?![A-Za-z0-9_])`, 'g'), '~');
  out = out.replace(HOME_DIRS, '~');
  out = out.replace(EMAIL, 'person@example.com');
  for (const pattern of TOKEN_PATTERNS) out = out.replace(pattern, '[redacted]');
  return out;
}

/** Whether a text still holds something the scrubber takes out. */
export function looksSensitive(text: string, home = os.homedir()): boolean {
  return scrubText(text, home) !== text;
}
