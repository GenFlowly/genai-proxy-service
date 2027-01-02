import type { LogFields } from '../runner/log';
import { saysAccountGone } from './accountGone';
import { FetchLike, forward, madeFor } from './forward';
import { EngineLink, relay } from './relay';
import type { Prepared, VaultHalf } from './vaultHalf';
import { isForward } from './handlers/agentNeeds';
import type { HandlerRegistry } from './registry';
import { loginRequired, message, notImplementedLocally, offline } from './respond';
import { featureOf, leftToApp, matchRoute } from './routes';
import { FACADE_CODES, FacadeRequest, HostIdentity, LOCAL_PARTITION, OnboardClaims, PartitionId, partitionOf, Route, RouteClass } from './types';

export interface FacadeOptions {
  routes: readonly Route[];
  registry: HandlerRegistry;
  identity: () => HostIdentity;
  /** This account's own access token for a forward, refreshed when needed; null when the app isn't signed in to it or has none now. */
  token: (account: PartitionId) => Promise<string | null>;
  /** The signed-in account's ID-token claims, for the page's onboard (see onboardBody); null without an ID token. main.ts fills it from the identity service. */
  onboardClaims?: () => OnboardClaims | null;
  apiOrigin: string;
  /** Whether this Mac has a network and an address to send a change to (serverCall). */
  online: () => boolean;
  /** Whether a read can get through to our API (Connectivity.reachesCloud): one that can't is OFFLINE now, not once the network gives up. */
  reachesCloud: () => Promise<boolean>;
  fetch: FetchLike;
  userAgent?: string;
  /** Hears the account whose forwarded call about itself the server answered 404 or 410: it is gone. */
  accountGone?: (account: PartitionId) => void;
  /** One line per call: method, path, class, status, duration. Never a header, never a body. */
  log: (event: string, fields: LogFields) => void;
  /**
   * The engine sidecar's readiness (UA-605): while it isn't ready, turn and search routes answer
   * 503 ENGINE_STARTING with Retry-After, or ENGINE_FAILED once it can't run. Null when the sidecar
   * is ready or this build runs none.
   */
  engine?: () => EngineGate | null;
  /**
   * The engine sidecar the page's calls are relayed to (UA-610): every /api call but the public
   * release feed, the cloud-only routes and what it leaves to the app (routes.ts LEFT_TO_APP) goes
   * there; a route it answers 404 ENGINE_ROUTE_UNKNOWN all the same is answered by the route table,
   * and logged as an error. Left out (a build with no engine), the route table answers everything.
   */
  relay?: EngineLink;
  /** Electron's half of a relayed connector call (vaultHalf.ts, UA-613): a key's value to the vault, this Mac on the connector list. */
  vault?: VaultHalf;
  /** How long a relayed call waits for a sidecar that is starting (relay.ts READY_WAIT_MS). */
  relayWaitMs?: number;
  /**
   * Hears each call of a host identity but the release feed and the cloud-only routes: its method, its route's pattern (no ids), and
   * who answered it: the sidecar; the route table for a call the sidecar leaves to the app (routes.ts LEFT_TO_APP), not relayed;
   * or the table after the sidecar answered ENGINE_ROUTE_UNKNOWN (a fallback, logged as an error).
   */
  relayed?: (method: string, route: string, answeredBy: 'engine' | 'app' | 'table') => void;
}

/** Why a turn or a search waits: the sidecar is starting (ask again after retryAfterMs) or failed. */
export interface EngineGate {
  code: 'ENGINE_STARTING' | 'ENGINE_FAILED';
  retryAfterMs: number | null;
}

/** The routes that need the engine: turns, their reattach and resume, and search. */
export const ENGINE_HANDLERS: ReadonlySet<string> = new Set(['generate.stream', 'generate.text', 'runs.reattach', 'runs.resume', 'engine.relay']);

/** The 503 a turn or a search gets while the engine isn't ready. */
export function engineNotReady(gate: EngineGate): Response {
  const response = message(503, gate.code, gate.retryAfterMs !== null ? { retryAfterMs: String(gate.retryAfterMs) } : {});
  if (gate.retryAfterMs !== null) response.headers.set('retry-after', String(Math.max(1, Math.ceil(gate.retryAfterMs / 1000))));
  return response;
}

/** An attachment's bytes: the one read the page can't say an account for, as its images ask for it; the engine looks it up under the account in use. */
const NAMELESS_READ = /^\/v1\/attachments\/[^/]+\/content$/;

/**
 * The refusal of a call that isn't for the account in use now, or null when it is (UA-846). The page names the account
 * a call was made for, and repeats it as it was: after a switch or a sign-out it is refused at every try, for the
 * engine and for the cloud, before anything reads or keeps it.
 */
export function refusedCaller(request: Pick<FacadeRequest, 'method' | 'path' | 'headers' | 'partition'>): Response | null {
  const caller = madeFor(request.headers, request.partition);
  if (caller === 'this') return null;
  if (caller === 'another') return message(409, FACADE_CODES.ACCOUNT_CHANGED);
  if (!request.headers.has('authorization') && (request.method === 'GET' || request.method === 'HEAD') && NAMELESS_READ.test(request.path)) return null;
  return message(400, 'INVALID_AUTHORIZATION', {}, "The call doesn't say which account it is for.");
}

/** The routes about the account itself: one of them says when it is gone from the server (saysAccountGone). */
const ACCOUNT_ROUTES = ['/v1/onboard', '/v1/profile'];

/** The request as a handler sees it: the path below /api, the parsed query, the body read once. */
export function toFacadeRequest(raw: Request, identity: HostIdentity): FacadeRequest & { body(): Promise<string | null>; bytes(): Promise<Buffer | null> } {
  const url = new URL(raw.url);
  const path = url.pathname.replace(/^\/api(?=\/|$)/, '') || '/';
  const bodyless = raw.method === 'GET' || raw.method === 'HEAD';
  let bytes: Promise<Buffer> | null = null;
  const readBytes = (): Promise<Buffer> => {
    if (!bytes) bytes = bodyless ? Promise.resolve(Buffer.alloc(0)) : raw.arrayBuffer().then((buffer) => Buffer.from(buffer));
    return bytes;
  };
  const readText = async (): Promise<string> => (await readBytes()).toString('utf8');
  return {
    method: raw.method,
    url,
    path,
    query: url.searchParams,
    headers: raw.headers,
    identity,
    partition: partitionOf(identity) ?? LOCAL_PARTITION,
    text: readText,
    json: async <T,>() => {
      const body = await readText();
      if (!body) return null;
      try {
        return JSON.parse(body) as T;
      } catch {
        return null;
      }
    },
    body: async () => (bodyless ? null : readText()),
    bytes: async () => (bodyless ? null : readBytes()),
  };
}

/**
 * The /api branch of the app scheme (design rules 7 to 10): the route table decides the class, the
 * identity decides the answer. `local` is answered by the named handler, or 501 until one is
 * registered; a handler that answers the FORWARD sentinel (handlers/agentNeeds.ts) hands the
 * request to the server after all, as a `forward` route, its body sent again as it came. `forward`
 * goes to our API with the real token when signed in; as This Mac it is 401 LOGIN_REQUIRED, with a
 * cached account 503 OFFLINE; a change that went out and got no answer is 502 ANSWER_LOST. `public` always goes to our API, with no token. A route not in the
 * table is forwarded.
 */
/** The page's onboard body keys that name who the page thinks it is: replaced by the account's own claims. */
const IDENTITY_KEYS = ['sub', 'id', 'customerId', 'name', 'email', 'picture', 'client'];

/**
 * The body of a signed-in page's POST /v1/onboard, as the server wants it (UA-446): the page sends
 * its host user, whose id is the customer id, as `sub`, and the server refuses a `sub` that isn't
 * the token's subject (TOKEN_SUBJECT_MISMATCH). So the body is made again from the account's
 * ID-token claims, as the app's own onboard sends them, with the page's other fields kept.
 */
export function onboardBody(pageBody: string | null, claims: OnboardClaims | null): string {
  let page: Record<string, unknown> = {};
  try {
    const parsed: unknown = pageBody ? JSON.parse(pageBody) : null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) page = parsed as Record<string, unknown>;
  } catch {
    page = {};
  }
  const extras = Object.fromEntries(Object.entries(page).filter(([key]) => !IDENTITY_KEYS.includes(key)));
  return JSON.stringify({ ...extras, ...(claims ?? {}), client: 'REACT_APP' });
}

/**
 * Whether a call goes to the sidecar first (UA-610): every call of a host identity but the public
 * release feed and the cloud-only routes (sharing, developer keys, account deletion, the signed-in
 * account's onboard and profile), which stay in Electron. Of these, what the sidecar leaves to the
 * app (routes.ts LEFT_TO_APP) is answered by the route table without a relay.
 */
export function relayed(route: Route | null, request: FacadeRequest): boolean {
  if (request.identity.mode === 'none') return false;
  return route?.class !== 'public' && !route?.cloud;
}

export function createFacade(options: FacadeOptions): (raw: Request) => Promise<Response> {
  const forwardOptions = { apiOrigin: options.apiOrigin, fetch: options.fetch, userAgent: options.userAgent };
  const answer = async (raw: Request, request: ReturnType<typeof toFacadeRequest>): Promise<{ response: Response; routeClass: RouteClass | 'engine' | 'none' }> => {
    const refused = refusedCaller(request);
    /** The refusal of a call that waited while somebody else came into use. */
    const changed = () => ((partitionOf(options.identity()) ?? LOCAL_PARTITION) === request.partition ? null : message(409, FACADE_CODES.ACCOUNT_CHANGED));
    const matched = await matchRoute(options.routes, request);
    if (refused && matched?.route.class !== 'public') return { response: refused, routeClass: 'none' };
    if (options.relay && relayed(matched?.route ?? null, request)) {
      const route = matched?.route.pattern ?? '/v1/*';
      if (leftToApp(request)) {
        options.relayed?.(request.method, route, 'app');
      } else {
        const prepared: Prepared = options.vault ? await options.vault.before(request, await request.bytes()) : { body: await request.bytes(), headers: request.headers };
        if (prepared instanceof Response) {
          options.vault?.settled(request);
          return { response: prepared, routeClass: 'engine' };
        }
        let relayedAnswer: Awaited<ReturnType<typeof relay>>;
        try {
          relayedAnswer = await relay(options.relay, { method: request.method, url: request.url, headers: prepared.headers, identity: request.identity, body: prepared.body, refused: changed, commit: prepared.commit }, options.relayWaitMs);
        } finally {
          if (options.vault) options.vault.settled(request);
        }
        options.relayed?.(request.method, route, relayedAnswer === 'unknown' ? 'table' : 'engine');
        if (relayedAnswer !== 'unknown') return { response: options.vault ? await options.vault.after(request, relayedAnswer) : relayedAnswer, routeClass: 'engine' };
        // The sidecar answers every call but LEFT_TO_APP's: one it doesn't is a gap in it, answered by the table meanwhile.
        options.log('facade fallback', { level: 'error', method: request.method, route });
      }
    }
    let routeClass: RouteClass = matched?.route.class ?? 'forward';
    if (matched && routeClass === 'local') {
      const { route, params } = matched;
      const gate = route.handlerName && ENGINE_HANDLERS.has(route.handlerName) ? options.engine?.() ?? null : null;
      if (gate) return { response: engineNotReady(gate), routeClass };
      const handler = route.handler ?? (route.handlerName ? options.registry.get(route.handlerName) : undefined);
      if (!handler) return { response: notImplementedLocally(route.handlerName ?? route.pattern), routeClass };
      const response = await handler(request, params);
      if (!isForward(response)) return { response, routeClass };
      routeClass = 'forward';
    }
    const feature = matched?.route.feature ?? featureOf(request.path);
    if (routeClass === 'forward') {
      if (request.identity.mode === 'cached') return { response: offline(feature), routeClass };
      if (request.identity.mode !== 'signedIn') return { response: loginRequired(feature), routeClass };
    }
    const change = request.method !== 'GET' && request.method !== 'HEAD';
    const body = await request.body();
    const token = routeClass === 'public' ? null : await options.token(request.partition);
    if (routeClass === 'forward') {
      // The token and the claims are of the account the call was let in for, or it doesn't go out.
      const open = change ? options.online() : await options.reachesCloud();
      const response = changed() ?? (token && open ? null : offline(feature));
      if (response) return { response, routeClass };
    }
    const sent = routeClass === 'forward' && request.method === 'POST' && request.path === '/v1/onboard' ? onboardBody(body, options.onboardClaims?.() ?? null) : body;
    let response: Response;
    try {
      response = await forward(request, sent, token, forwardOptions);
    } catch {
      return { response: change ? message(502, FACADE_CODES.ANSWER_LOST) : offline(feature), routeClass };
    }
    if (routeClass === 'forward' && (response.status === 404 || response.status === 410) && ACCOUNT_ROUTES.includes(request.path)
      && saysAccountGone(response.status, await response.clone().json().catch(() => null))) options.accountGone?.(request.partition);
    return { response, routeClass };
  };
  return async (raw: Request): Promise<Response> => {
    const started = Date.now();
    const request = toFacadeRequest(raw, options.identity());
    let outcome: { response: Response; routeClass: RouteClass | 'engine' | 'none' };
    try {
      outcome = await answer(raw, request);
    } catch (error) {
      options.log('facade failed', { method: request.method, path: request.path, reason: (error as Error).name || 'Error' });
      outcome = { response: message(500, 'INTERNAL_ERROR', {}, 'The Mac app could not answer.'), routeClass: 'none' };
    }
    options.log('facade', { method: request.method, path: request.path, class: outcome.routeClass, identity: request.identity.mode, status: outcome.response.status, ms: Date.now() - started });
    return outcome.response;
  };
}
