import type { HostIdentity } from '../facade/types';

/**
 * The contract between Electron and the engine sidecar (P-UA-43): what the sidecar is given at
 * launch, who each request is for, and the routes each side answers. The Python half
 * (`hosts.mac`) keeps to the same shapes.
 */

/** The one JSON line written to the sidecar's stdin, which is then closed. Nothing secret goes in env or argv. */
export interface LaunchMessage {
  /** The per-launch token, base64 of 32 random bytes; the sidecar holds it in memory only. */
  token: string;
  /** Where the sidecar listens: `/engine/*` and the proxy's `/api/v1/*`. */
  apiSocket: string;
  /** Where Electron listens for the sidecar: the vendor gateway, our API (`/cloud/*`), the coding and MCP ports, `/host/*`. */
  hostSocket: string;
  dataDir: string;
  modelsDir: string;
  /** The models the person downloaded, beside the bundled ones. */
  downloadedModelsDir?: string;
  /** The version the app is paired with: the health route must answer it, or the sidecar is `failed`. */
  engineVersion: string;
  /** The person's "Send crash reports" setting at launch: the sidecar's SDK starts only when it is on. */
  crashReports: boolean;
  /** This launch is the wake after a sleep that parked the sidecar mid-run: its runs' streams say they paused (UA-617). */
  wokeFromSleep?: boolean;
}

/** The module the sidecar runs as: `<engine>/bin/python3.11 -m hosts.mac`, in the package's root. */
export const HOST_MODULE = 'hosts.mac';
export const PYTHON = 'bin/python3.11';

/** What the sidecar ends with when it can't start (hosts/mac/exit_codes.py). None is from 64 to 78, where sandbox-exec, which launches it, has its own: 71 for a program it can't start, 65 for a profile it can't read. */
export const EXIT_CODES = {
  BAD_LAUNCH: 40,
  /** It isn't the version it was launched as. */
  VERSION: 41,
  /** Its database is a newer engine's. */
  SCHEMA_TOO_NEW: 42,
  /** The data of a removed account can't be deleted. */
  REMOVAL: 43,
  STARTUP: 44,
  LOCKED: 45,
} as const;

/** The codes of engines before 0.1.3 for VERSION and SCHEMA_TOO_NEW: theirs only with a line of the sidecar's own on stderr. */
export const EARLIER_EXIT_CODES = { VERSION: 65, SCHEMA_TOO_NEW: 66 } as const;

/** What each line the sidecar's own log writes to stderr starts with: such a line has no error's text. Whatever a library prints lacks it. */
export const LOG_MARK = '\u001f';

/** Whether the line is the sentence the sidecar ends with (`__main__._fail`), without the mark in engines before 0.1.3. */
export const isLastWords = (line: string): boolean => (line.startsWith(LOG_MARK) ? line.slice(LOG_MARK.length) : line).startsWith('engine: ');

/** `X-Identity` on every api request: the mode, the partition the request reads and writes, and the user. */
export interface IdentityHeader {
  mode: 'local' | 'cached' | 'signedIn';
  partition: string;
  user: { id: string; name: string; email: string | null } | null;
}

/** The identity header for who the app is; null on the live site, where nothing goes to the sidecar. */
export function identityHeader(identity: HostIdentity): IdentityHeader | null {
  if (identity.mode === 'none') return null;
  if (identity.mode === 'local') return { mode: 'local', partition: 'local', user: null };
  return { mode: identity.mode, partition: identity.user.id, user: { id: identity.user.id, name: identity.user.name, email: identity.user.email ?? null } };
}

/** `GET /engine/health`. */
export interface EngineHealth {
  version: string;
  ready: boolean;
  modelLoaded: boolean;
  pendingRuns: number;
  /** A removal noted while no engine could start (removals.ts) wasn't made: an account's data is still here. */
  removalOpen: boolean;
}

export function parseHealth(body: unknown): EngineHealth | null {
  if (!body || typeof body !== 'object') return null;
  const { version, ready, modelLoaded, pendingRuns, removalOpen } = body as Record<string, unknown>;
  if (typeof version !== 'string' || typeof ready !== 'boolean') return null;
  return { version, ready, modelLoaded: modelLoaded === true, pendingRuns: typeof pendingRuns === 'number' && pendingRuns >= 0 ? pendingRuns : 0, removalOpen: removalOpen === true };
}

/** The codes the engine's host side sends; the apps translate them like every server message. */
export const ENGINE_CODES = {
  /** The sidecar isn't answering yet (starting, restarting, or its package isn't in place). Params: none; `Retry-After` says when to ask again. */
  ENGINE_STARTING: 'ENGINE_STARTING',
  /** The sidecar couldn't be started; the page offers Export diagnostics. */
  ENGINE_FAILED: 'ENGINE_FAILED',
  /** A request on an engine socket without a valid token handshake. */
  ENGINE_UNAUTHORIZED: 'ENGINE_UNAUTHORIZED',
} as const;

/** The refusals of the sidecar's way to our API (`/cloud/*` on the host socket). Never carries a token, an address or a body. */
export const CLOUD_CODES = {
  /** A call for `local`, or for an account this Mac isn't signed in to now (cached, signed out). */
  ACCOUNT_NOT_SIGNED_IN: 'ACCOUNT_NOT_SIGNED_IN',
  /** A method and path that aren't among the sidecar's (CLOUD_ROUTES). */
  CLOUD_NOT_ALLOWED: 'CLOUD_NOT_ALLOWED',
  /** Our API, or the bucket, gave no answer: the sidecar takes it for being offline. */
  CLOUD_UNREACHABLE: 'CLOUD_UNREACHABLE',
  /** Our API named an address for a file that isn't our bucket's. */
  CLOUD_FILE_NOT_OURS: 'CLOUD_FILE_NOT_OURS',
  /** A file's name that was never given out, was used already, or is another partition's. */
  CLOUD_FILE_UNKNOWN: 'CLOUD_FILE_UNKNOWN',
  /** A file without a length, or longer than one may be. */
  CLOUD_FILE_TOO_LARGE: 'CLOUD_FILE_TOO_LARGE',
} as const;

/** The vendor gateway's own refusals (`/vendor/*` on the host socket). Never carries a key, a URL or a body. */
export const GATEWAY_CODES = {
  VENDOR_UNKNOWN: 'VENDOR_UNKNOWN',
  VENDOR_KEY_MISSING: 'VENDOR_KEY_MISSING',
  VENDOR_NOT_ALLOWED: 'VENDOR_NOT_ALLOWED',
  VENDOR_UNREACHABLE: 'VENDOR_UNREACHABLE',
  VENDOR_TLS: 'VENDOR_TLS',
  /** A vendor, coding or MCP call that names no partition (X-Engine-Partition). */
  PARTITION_REQUIRED: 'PARTITION_REQUIRED',
  /** A call for a partition this Mac doesn't have (not `local`, not an account the Build store knows). */
  PARTITION_UNKNOWN: 'PARTITION_UNKNOWN',
} as const;
