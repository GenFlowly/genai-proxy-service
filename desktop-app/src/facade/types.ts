/**
 * The contract between the facade (the app scheme's `/api` branch), its handlers and the identity
 * service. Design: Linear I-3 "Design: offline-first Build", rules 1-3 and 7-10. Everything that
 * answers the page's API calls builds on these types; nothing here knows a database or a window.
 */

/** Who the app is. The same shape the page gets through the bridge (`HostIdentity` in macBridge.ts). */
export type HostIdentity =
  | { mode: 'none' }
  | { mode: 'local'; user: { id: 'local'; name: 'This Mac' } }
  | { mode: 'cached'; user: HostUser }
  | { mode: 'signedIn'; user: HostUser };

/** The signed-in account's ID-token claims, as the server's onboard wants them (the facade's onboardClaims dependency). */
export interface OnboardClaims {
  sub: string;
  name?: string;
  email?: string;
  picture?: string;
}

export interface HostUser {
  /** The customer id, the Build store's partition for this account. */
  id: string;
  name: string;
  email?: string;
  picture?: string;
}

/** The Build store's partition a request reads and writes: `local` before any sign-in, else the customer id. */
export type PartitionId = string;

export const LOCAL_PARTITION: PartitionId = 'local';

/** The partition of an identity, or null for `none` (the page is then the website, with no facade). */
export function partitionOf(identity: HostIdentity): PartitionId | null {
  if (identity.mode === 'none') return null;
  return identity.mode === 'local' ? LOCAL_PARTITION : identity.user.id;
}

/** How a route is answered. Every route the page calls is in exactly one class (design rule 7). */
export type RouteClass = 'local' | 'forward' | 'public';

/** One API call from the page, as a handler sees it. `path` is below `/api`, so `/v1/conversations`. */
export interface FacadeRequest {
  method: string;
  url: URL;
  path: string;
  query: URLSearchParams;
  headers: Headers;
  identity: HostIdentity;
  partition: PartitionId;
  /** The body as text, read once; empty for a GET. */
  text(): Promise<string>;
  /** The body parsed as JSON, or null when it isn't JSON. */
  json<T = unknown>(): Promise<T | null>;
}

/** The named parts of a route's pattern, such as `conversationId` in `/v1/conversation/:conversationId`. */
export type RouteParams = Record<string, string>;

export type Handler = (request: FacadeRequest, params: RouteParams) => Promise<Response>;

/**
 * One line of the route table: method, a pattern with `:name` parts (and `*` for the rest), its
 * class and, for `local`, its handler: by name, looked up in the registry at request time, so
 * handler modules plug in on their own; or given directly.
 */
export interface Route {
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS' | '*';
  pattern: string;
  class: RouteClass;
  /**
   * Narrows a pattern that depends on more than the path, such as `space=build` against
   * `space=chat`, or whether the Build store knows the item; the first line whose `when` holds wins.
   */
  when?: (request: FacadeRequest, params: RouteParams) => boolean | Promise<boolean>;
  handler?: Handler;
  handlerName?: string;
  /** What a refusal of this route names (`LOGIN_REQUIRED` and `OFFLINE` carry it as `feature`). */
  feature?: Feature;
  /**
   * A route only the cloud answers (sharing, developer keys, account deletion, the signed-in
   * account's onboard and profile): never relayed to the engine sidecar, refused LOGIN_REQUIRED as
   * This Mac and OFFLINE while cached.
   */
  cloud?: true;
}

/** The message codes the facade itself sends. The apps translate them like every server message. */
export const FACADE_CODES = {
  /** A route or feature that needs the account, asked for with no account. Params: `feature`. */
  LOGIN_REQUIRED: 'LOGIN_REQUIRED',
  /** A route that needs our server, asked for while the account is cached. Params: `feature`. */
  OFFLINE: 'OFFLINE',
  /** A local route whose handler isn't in this build yet. */
  NOT_IMPLEMENTED_LOCALLY: 'NOT_IMPLEMENTED_LOCALLY',
  /** A turn or a search while the engine sidecar is starting (UA-605). Params: `retryAfterMs`; the answer carries Retry-After. */
  ENGINE_STARTING: 'ENGINE_STARTING',
  ENGINE_STOPPED: 'ENGINE_STOPPED',
  /** A change that went out to our server and got no answer (UA-851): it may have been done. */
  ANSWER_LOST: 'ANSWER_LOST',
  /** A turn or a search once the engine sidecar can't run; the page offers Export diagnostics. */
  ENGINE_FAILED: 'ENGINE_FAILED',
  /** The call was made for an account that isn't the one in use any more (UA-846): nothing was done. The page never repeats it. */
  ACCOUNT_CHANGED: 'ACCOUNT_CHANGED',
  /** This Mac reaches no internet (the connectivity probe, I-9 rule 38): replies wait; search and memory work. */
  NO_INTERNET: 'NO_INTERNET',
  /** The vendor gateway couldn't reach the model provider with the internet up; shown on the reply card, never as a toast. */
  VENDOR_UNREACHABLE: 'VENDOR_UNREACHABLE',
  /** A key set on this Mac lost to a newer one set elsewhere (I-9 rule 4). Params: `replacedAt`, a UTC instant. */
  KEY_REPLACED_ELSEWHERE: 'KEY_REPLACED_ELSEWHERE',
  /** A connector key of this Mac's that the cloud didn't take: another one was stored since it was typed (UA-890). Params: `name`, the key's. */
  KEY_CHANGED_MEANWHILE: 'KEY_CHANGED_MEANWHILE',
  /** Told while a sign-out waits for a "Sync this Mac". */
  SIGN_OUT_AFTER_SYNC: 'SIGN_OUT_AFTER_SYNC',
  /** An MCP server at a private address the person didn't allow on this Mac (UA-801). Params: `address`, its scheme, host and port. */
  CONNECTOR_ADDRESS_NOT_ALLOWED: 'CONNECTOR_ADDRESS_NOT_ALLOWED',
  CONNECTOR_KEY_NOT_ALLOWED: 'CONNECTOR_KEY_NOT_ALLOWED',
  /** A connector's key with a name the engine and the cloud would each read as another. */
  KEY_NAME_INVALID: 'KEY_NAME_INVALID',
} as const;

export type FacadeCode = (typeof FACADE_CODES)[keyof typeof FACADE_CODES];

/** What a refusal names, so the message can say what needs the account. */
export type Feature = 'steps' | 'connectors' | 'attachments' | 'chat' | 'account' | 'search' | 'sync' | string;

/** What the page sends in place of a token under a host identity starts with this. The facade never forwards it. */
export const HOST_TOKEN_MARKER = 'host-identity';

/**
 * What a call made for this account carries as its token (macBridge.ts hostToken makes the same one): the marker and
 * the account's id. The facade compares it with the account in use, and never reads an account out of it.
 */
export function hostToken(account: PartitionId): string {
  return `${HOST_TOKEN_MARKER}.${encodeURIComponent(account)}`;
}
