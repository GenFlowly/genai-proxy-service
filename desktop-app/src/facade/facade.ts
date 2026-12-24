import type { LogFields } from '../runner/log';
import { carriesMarker, FetchLike, forward } from './forward';
import { isForward } from './handlers/agentNeeds';
import type { HandlerRegistry } from './registry';
import { loginRequired, message, notImplementedLocally, offline } from './respond';
import { featureOf, matchRoute } from './routes';
import { FacadeRequest, HostIdentity, LOCAL_PARTITION, OnboardClaims, partitionOf, Route, RouteClass } from './types';

export interface FacadeOptions {
  routes: readonly Route[];
  registry: HandlerRegistry;
  identity: () => HostIdentity;
  /** The account's access token for a forward, refreshed when needed; null when there is none now. */
  token: () => Promise<string | null>;
  /** The signed-in account's ID-token claims, for the page's onboard (see onboardBody); null without an ID token. main.ts fills it from the identity service. */
  onboardClaims?: () => OnboardClaims | null;
  apiOrigin: string;
  fetch: FetchLike;
  userAgent?: string;
  /** Hears a forwarded call about the account that the server answered 404 or 410: the account is gone. */
  accountGone?: () => void;
  /** One line per call: method, path, class, status, duration. Never a header, never a body. */
  log: (event: string, fields: LogFields) => void;
  /**
   * The engine sidecar's readiness (UA-605): while it isn't ready, turn and search routes answer
   * 503 ENGINE_STARTING with Retry-After, or ENGINE_FAILED once it can't run. Null when the sidecar
   * is ready or this build runs none.
   */
  engine?: () => EngineGate | null;
}

/** Why a turn or a search waits: the sidecar is starting (ask again after retryAfterMs) or failed. */
export interface EngineGate {
  code: 'ENGINE_STARTING' | 'ENGINE_FAILED';
  retryAfterMs: number | null;
}

/** The routes that need the engine: turns, their reattach and resume, and search. */
export const ENGINE_HANDLERS: ReadonlySet<string> = new Set(['generate.stream', 'generate.text', 'runs.reattach', 'runs.resume', 'search.unified']);

/** The 503 a turn or a search gets while the engine isn't ready. */
export function engineNotReady(gate: EngineGate): Response {
  const response = message(503, gate.code, gate.retryAfterMs !== null ? { retryAfterMs: String(gate.retryAfterMs) } : {});
  if (gate.retryAfterMs !== null) response.headers.set('retry-after', String(Math.max(1, Math.ceil(gate.retryAfterMs / 1000))));
  return response;
}

/** Routes whose 404 or 410 means the account itself is gone from the server. */
const ACCOUNT_ROUTES = ['/v1/onboard', '/v1/profile'];

/** The request as a handler sees it: the path below /api, the parsed query, the body read once. */
export function toFacadeRequest(raw: Request, identity: HostIdentity): FacadeRequest & { body(): Promise<string | null> } {
  const url = new URL(raw.url);
  const path = url.pathname.replace(/^\/api(?=\/|$)/, '') || '/';
  let text: Promise<string> | null = null;
  const readText = (): Promise<string> => {
    if (!text) text = raw.method === 'GET' || raw.method === 'HEAD' ? Promise.resolve('') : raw.text();
    return text;
  };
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
    body: async () => (raw.method === 'GET' || raw.method === 'HEAD' ? null : readText()),
  };
}

/**
 * The /api branch of the app scheme (design rules 7 to 10): the route table decides the class, the
 * identity decides the answer. `local` is answered by the named handler, or 501 until one is
 * registered; a handler that answers the FORWARD sentinel (handlers/agentNeeds.ts) hands the
 * request to the server after all, as a `forward` route, its body sent again as it came. `forward`
 * goes to our API with the real token when signed in; as This Mac it is 401 LOGIN_REQUIRED, with a
 * cached account 503 OFFLINE. `public` always goes to our API, with no token. A route not in the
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

export function createFacade(options: FacadeOptions): (raw: Request) => Promise<Response> {
  const forwardOptions = { apiOrigin: options.apiOrigin, fetch: options.fetch, userAgent: options.userAgent };
  const answer = async (raw: Request, request: ReturnType<typeof toFacadeRequest>): Promise<{ response: Response; routeClass: RouteClass | 'none' }> => {
    const matched = await matchRoute(options.routes, request);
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
    const token = routeClass === 'public' ? null : await options.token();
    if (routeClass === 'forward' && !token) return { response: offline(feature), routeClass };
    if (routeClass === 'forward' && !carriesMarker(request.headers) && request.headers.has('authorization')) {
      // A page under a host identity never holds a token; one that sends something else is not our page.
      return { response: message(400, 'INVALID_AUTHORIZATION', {}, 'The page sent an Authorization header that is not the host marker.'), routeClass };
    }
    const body = await request.body();
    const sent = routeClass === 'forward' && request.method === 'POST' && request.path === '/v1/onboard' ? onboardBody(body, options.onboardClaims?.() ?? null) : body;
    let response: Response;
    try {
      response = await forward(request, sent, token, forwardOptions);
    } catch {
      return { response: offline(feature), routeClass };
    }
    if (routeClass === 'forward' && (response.status === 404 || response.status === 410) && ACCOUNT_ROUTES.includes(request.path)) options.accountGone?.();
    return { response, routeClass };
  };
  return async (raw: Request): Promise<Response> => {
    const started = Date.now();
    const request = toFacadeRequest(raw, options.identity());
    let outcome: { response: Response; routeClass: RouteClass | 'none' };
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
