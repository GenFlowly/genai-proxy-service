import type http from 'http';
import { IDENTITY_HEADER } from '../engine/auth';
import { identityHeader } from '../engine/contract';
import type { EngineRequest } from '../engine/unixHttp';
import type { EngineGate } from './facade';
import { message } from './respond';
import { FACADE_CODES, type FacadeRequest, type Handler, type HostIdentity } from './types';

/** What the sidecar answers for an /api path it doesn't serve: the relay falls back to the TypeScript handler (UA-610). */
export const ROUTE_UNKNOWN = 'ENGINE_ROUTE_UNKNOWN';

/** How long a call waits for a sidecar that is starting or restarting before it is answered ENGINE_STARTING. */
export const READY_WAIT_MS = 10_000;

/** The sidecar as the relay reaches it: its readiness, and an authenticated request to its api socket. */
export interface EngineLink {
  /** Why it can't take a call now (starting, failed); null when it is ready. */
  gate(): EngineGate | null;
  /** True once it is ready; false after `ms`, or at once when it is installing or failed. */
  ready(ms: number): Promise<boolean>;
  /** A request on its api socket, the token handshake added; the answer is handed over as it comes. */
  open(request: EngineRequest, onResponse: (res: http.IncomingMessage) => void): http.ClientRequest;
}

/** The page's call as the relay sends it: the scheme URL, the page's headers, the body read once. */
export interface RelayCall {
  method: string;
  url: URL;
  headers: Headers;
  identity: HostIdentity;
  body: Buffer | null;
  /** Asked once the sidecar can take the call: the refusal of one whose account isn't in use any more by then. */
  refused?: () => Response | null;
  /** What the app does of the call itself (vaultHalf.ts), once nothing but the sidecar's answer is left of it. */
  commit?: () => Promise<void>;
}

/** Page headers that never reach the sidecar: the connection's own, the page's marker token, and what only Electron may say. */
const DROPPED = new Set(['host', 'connection', 'keep-alive', 'transfer-encoding', 'content-length', 'origin', 'referer', 'upgrade', 'te', 'trailer',
  'authorization', 'cookie', IDENTITY_HEADER]);
/** Answer headers of the socket's connection, not of the answer. */
const HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'content-length']);

/** The headers the sidecar gets: the page's but the dropped ones and any `x-engine-*`, plus who the call is for. */
export function relayHeaders(headers: Headers, identity: HostIdentity): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (DROPPED.has(lower) || lower.startsWith('x-engine-')) return;
    out[lower] = value;
  });
  const who = identityHeader(identity);
  if (who) out[IDENTITY_HEADER] = JSON.stringify(who);
  return out;
}

/** A Node answer as a fetch Response, streamed with backpressure; cancelling it ends the request to the sidecar. */
function webResponse(res: http.IncomingMessage, req: http.ClientRequest, body: Buffer | null): Response {
  const headers = new Headers();
  for (const [name, value] of Object.entries(res.headers)) {
    if (value === undefined || HOP.has(name)) continue;
    for (const one of Array.isArray(value) ? value : [value]) headers.append(name, one);
  }
  const status = res.statusCode ?? 502;
  if (status === 204 || status === 304) {
    res.resume();
    return new Response(null, { status, headers });
  }
  if (body) return new Response(new Uint8Array(body), { status, headers });
  // A page that stops reading (a reload, a navigation) cancels the stream; what the socket still says after is dropped, never
  // handed to a closed controller, whose throw would be an uncaught error in the main process.
  let open = true;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      res.on('data', (chunk: Buffer) => {
        if (!open) return;
        controller.enqueue(new Uint8Array(chunk));
        if ((controller.desiredSize ?? 1) <= 0) res.pause();
      });
      res.on('end', () => {
        if (!open) return;
        open = false;
        controller.close();
      });
      res.on('error', (error) => {
        if (!open) return;
        open = false;
        controller.error(error);
      });
    },
    pull() {
      res.resume();
    },
    cancel() {
      open = false;
      req.destroy();
    },
  });
  return new Response(stream, { status, headers });
}

/** Whether an answer is the sidecar saying it doesn't serve the route. */
function isUnknownRoute(status: number, body: Buffer): boolean {
  if (status !== 404) return false;
  try {
    return (JSON.parse(body.toString('utf8')) as { code?: unknown }).code === ROUTE_UNKNOWN;
  } catch {
    return false;
  }
}

/** The 503 a call gets while the sidecar can't take it: ENGINE_STARTING with Retry-After, or ENGINE_FAILED. */
export function notReady(gate: EngineGate): Response {
  const response = message(503, gate.code, gate.retryAfterMs !== null ? { retryAfterMs: String(gate.retryAfterMs) } : {});
  if (gate.retryAfterMs !== null) response.headers.set('retry-after', String(Math.max(1, Math.ceil(gate.retryAfterMs / 1000))));
  return response;
}

/**
 * Relays one of the page's /api calls to the sidecar (UA-610, I-9 rule 12): same method, path and
 * query, the page's headers but its marker token, X-Identity and the partition added, the token
 * handshake on the socket, the body as it came; the answer streamed back as it comes. A sidecar
 * that is starting is waited for up to `waitMs`, then the call answers ENGINE_STARTING; a failed one
 * ENGINE_FAILED. ENGINE_STARTING says that nothing was done, so the page may repeat the call: a
 * change that reached the socket and got no answer, or that the app did its part of, is
 * ENGINE_STOPPED instead (UA-847). `'unknown'` when the sidecar doesn't serve the route (404
 * ENGINE_ROUTE_UNKNOWN), so the caller answers it itself.
 */
export async function relay(link: EngineLink, call: RelayCall, waitMs = READY_WAIT_MS): Promise<Response | 'unknown'> {
  if (link.gate() && !(await link.ready(waitMs))) return notReady(link.gate() ?? { code: 'ENGINE_STARTING', retryAfterMs: 1_000 });
  const refused = call.refused?.();
  if (refused) return refused;
  await call.commit?.();
  const who = identityHeader(call.identity);
  const reads = call.method === 'GET' || call.method === 'HEAD';
  const body = call.body && !reads ? call.body : null;
  const request: EngineRequest = {
    method: call.method,
    ...(!reads && { fresh: true }),
    path: `${call.url.pathname}${call.url.search}`,
    // Node states no length for a DELETE's body, which the sidecar then reads as the next call.
    headers: { ...relayHeaders(call.headers, call.identity), ...(body && { 'content-length': String(body.length) }) },
    partition: who?.partition ?? null,
  };
  const unanswered = (taken: boolean) => (taken || call.commit
    ? message(502, FACADE_CODES.ENGINE_STOPPED)
    : notReady(link.gate() ?? { code: 'ENGINE_STARTING', retryAfterMs: 1_000 }));
  return new Promise<Response | 'unknown'>((resolve) => {
    let settled = false;
    const settle = (answer: Response | 'unknown') => {
      if (settled) return;
      settled = true;
      resolve(answer);
    };
    const onResponse = (res: http.IncomingMessage) => {
      if (res.statusCode !== 404) {
        settle(webResponse(res, req, null));
        return;
      }
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', () => settle(unanswered(false)));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        settle(isUnknownRoute(404, body) ? 'unknown' : webResponse(res, req, body));
      });
    };
    let req: http.ClientRequest;
    try {
      req = link.open(request, onResponse);
    } catch {
      settle(unanswered(false));
      return;
    }
    let reached = false;
    req.on('socket', (socket) => {
      if (!socket.connecting) reached = true;
      else socket.once('connect', () => { reached = true; });
    });
    req.on('error', () => settle(unanswered(reached && !reads)));
    req.end(body ?? undefined);
  });
}

/**
 * The route table's `engine.relay` lines (UA-619, UA-620: memory and search): routes only the sidecar
 * answers, so the table's answer is a relay of its own. Reached when the facade's relay is off or the
 * sidecar doesn't serve the route yet, which answers 404 ENGINE_ROUTE_UNKNOWN.
 */
export function relayHandler(link: EngineLink, waitMs = READY_WAIT_MS): Handler {
  return async (request: FacadeRequest) => {
    const text = request.method === 'GET' || request.method === 'HEAD' ? '' : await request.text();
    const answer = await relay(link, { method: request.method, url: request.url, headers: request.headers, identity: request.identity, body: text ? Buffer.from(text, 'utf8') : null }, waitMs);
    return answer === 'unknown' ? message(404, ROUTE_UNKNOWN, {}, "This isn't available on this Mac yet.") : answer;
  };
}
