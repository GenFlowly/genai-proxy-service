import { message } from './respond';
import { FACADE_CODES, hostToken, HOST_TOKEN_MARKER, type PartitionId } from './types';

/** Headers that are the connection's, not the request's: never passed on. */
const HOP_HEADERS = ['host', 'connection', 'keep-alive', 'transfer-encoding', 'content-length', 'origin', 'referer', 'upgrade', 'te', 'trailer', 'proxy-authorization', 'proxy-connection'];
/** Headers of the upstream connection: the body comes back decoded and streamed, so these would mislead the page. */
const UPSTREAM_HOP_HEADERS = ['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive'];

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface ForwardOptions {
  apiOrigin: string;
  /** Electron's network stack, none of whose answers is kept in the cache (main/netCache.ts). */
  fetch: FetchLike;
  /** Sent as the User-Agent when the page's own isn't passed on. */
  userAgent?: string;
}

/**
 * The page's request, as our API gets it: same method, path and query, the page's headers but
 * the connection's own, and the Authorization header replaced: the real token when one is given
 * (the page's carries hostToken), none for a public route.
 */
export function upstreamRequest(request: { method: string; url: URL; headers: Headers }, body: string | null, token: string | null, options: ForwardOptions): { url: string; init: RequestInit } {
  const headers = new Headers();
  request.headers.forEach((value, name) => {
    if (HOP_HEADERS.includes(name.toLowerCase())) return;
    if (name.toLowerCase() === 'authorization') return;
    headers.set(name, value);
  });
  if (token) headers.set('authorization', `Bearer ${token}`);
  if (options.userAgent && !headers.has('user-agent')) headers.set('user-agent', options.userAgent);
  const init: RequestInit = { method: request.method, headers, redirect: 'manual' };
  if (body !== null && request.method !== 'GET' && request.method !== 'HEAD') init.body = body;
  return { url: `${options.apiOrigin}${request.url.pathname}${request.url.search}`, init };
}

/** The upstream answer as the page gets it: status and headers as they came, the body streamed through. */
export function downstreamResponse(upstream: Response): Response {
  const headers = new Headers();
  upstream.headers.forEach((value, name) => {
    if (!UPSTREAM_HOP_HEADERS.includes(name.toLowerCase())) headers.set(name, value);
  });
  return new Response(upstream.status === 204 || upstream.status === 304 ? null : upstream.body, { status: upstream.status, statusText: upstream.statusText, headers });
}

/**
 * Whom a call was made for, against the account in use now: `this` one, `another` one (someone signed in or out since the
 * page made it), or `nobody`, when it carries anything else or nothing (a page under a host identity never holds a token).
 */
export function madeFor(headers: Headers, account: PartitionId): 'this' | 'another' | 'nobody' {
  const sent = headers.get('authorization') ?? '';
  if (sent === `Bearer ${hostToken(account)}`) return 'this';
  return sent.startsWith(`Bearer ${HOST_TOKEN_MARKER}.`) ? 'another' : 'nobody';
}

/** Forwards the request to our API and streams the answer back. Throws when the server can't be reached. */
export async function forward(request: { method: string; url: URL; headers: Headers }, body: string | null, token: string | null, options: ForwardOptions): Promise<Response> {
  const { url, init } = upstreamRequest(request, body, token, options);
  const upstream = await options.fetch(url, init);
  return downstreamResponse(upstream);
}

/** A GET the Mac makes to our API itself for this account, by the path below /api; null when the app isn't signed in to it or the server can't be reached. */
export type ServerGet = (account: PartitionId, pathAndQuery: string) => Promise<Response | null>;

/**
 * A call the Mac makes to our API itself, as ServerGet, with a JSON body when given. A change is null
 * only when it was known before that it can't go out; one that was tried and got no answer is 502
 * ANSWER_LOST, whatever the error: Chromium sends a request again by itself when the connection it
 * went out on breaks, and tells how the last try failed, not that the server had the first.
 */
export type ServerCall = (account: PartitionId, method: string, pathAndQuery: string, body?: unknown) => Promise<Response | null>;

/** The Mac's own calls to our API, sent as a forward is (upstreamRequest): that account's own token, the app's User-Agent. `online`: whether this Mac has a network and an address to send a change to. */
export function serverCall(options: ForwardOptions & { token: (account: PartitionId) => Promise<string | null>; online: () => boolean }): ServerCall {
  return async (account, method, pathAndQuery, body) => {
    const token = await options.token(account);
    const change = method !== 'GET';
    if (!token || (change && !options.online())) return null;
    const url = new URL(`unbiase-app://app/api${pathAndQuery}`);
    const headers = new Headers(body === undefined ? {} : { 'content-type': 'application/json' });
    try {
      return await forward({ method, url, headers }, body === undefined ? null : JSON.stringify(body), token, options);
    } catch {
      return change ? message(502, FACADE_CODES.ANSWER_LOST) : null;
    }
  };
}

/** The Mac's own GETs to our API (serverCall). */
export function serverGet(options: ForwardOptions & { token: (account: PartitionId) => Promise<string | null> }): ServerGet {
  const call = serverCall({ ...options, online: () => true });
  return (account, pathAndQuery) => call(account, 'GET', pathAndQuery);
}
