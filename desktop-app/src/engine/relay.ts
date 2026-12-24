import { message } from '../facade/respond';
import type { FacadeRequest, Handler } from '../facade/types';
import { IDENTITY_HEADER } from './auth';
import type { EngineCaller } from './search';

/** The X-Identity the sidecar reads (hosts/mac/README.md): the mode, the partition, the user but for This Mac. */
export function identityHeader(request: FacadeRequest): string {
  const { identity } = request;
  const user = identity.mode === 'cached' || identity.mode === 'signedIn' ? { id: identity.user.id, name: identity.user.name, email: identity.user.email ?? null } : null;
  return JSON.stringify({ mode: identity.mode, partition: request.partition, user });
}

/**
 * A route the sidecar answers (UA-620: search): the page's call as it came, below /api, with the
 * identity and the partition added, the sidecar's answer as it is. The facade's engine gate
 * answers 503 ENGINE_STARTING before this runs while the sidecar is starting.
 */
export function engineRelay(engine: () => EngineCaller | null): Handler {
  return async (request) => {
    const caller = engine();
    if (!caller) return message(503, 'ENGINE_STARTING', { retryAfterMs: '1000' });
    const body = await request.text();
    const search = request.url.search;
    try {
      const reply = await caller.request({
        method: request.method,
        path: `/api${request.path}${search}`,
        partition: request.partition,
        headers: {
          [IDENTITY_HEADER]: identityHeader(request),
          ...(body && { 'content-type': request.headers.get('content-type') ?? 'application/json' }),
        },
        ...(body && { body }),
        timeoutMs: 60_000,
      });
      const type = reply.headers['content-type'];
      return new Response(new Uint8Array(reply.body), { status: reply.status, headers: { 'content-type': typeof type === 'string' ? type : 'application/json' } });
    } catch {
      return message(503, 'ENGINE_STARTING', { retryAfterMs: '1000' });
    }
  };
}
